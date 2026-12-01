import { randomUUID } from 'crypto';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { type OutsourcedJob, Prisma, RepairStatus } from '@prisma/client';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { PrismaService } from '../../../shared/prisma.service';
import { setDueAt } from '../../integrations/bms/set-due-at';
import { OutsideShopsService } from '../../integrations/fleet/outside-shops.service';
import {
  NotificationsService,
  personActor,
} from '../../notifications/notifications.service';
import { applyStatusMove } from '../apply-status-move';
import {
  type Actor,
  outsourceEvent,
  stampedAt,
  whoName,
} from '../audit-events';
import type { SendToShopDto } from '../dto/outsourcing.dto';
import { OUTSOURCE_REASON_LIST } from '../lookups/lookup-lists';
import { releaseMechanics } from '../release-mechanics';
import { RepairsService, ticketInclude } from '../repairs.service';
import { assertFresh } from '../ticket-edits';
import { readableTickets } from '../ticket-access';
import { findMove } from '../ticket-transitions';
import {
  OPEN_JOB_STATES,
  SENDABLE_STATUSES,
  amountNeedsMoneyRight,
  badOutsource,
  canHandleJobMoney,
  jobOpen,
  jobOrderNumber,
  presentJob,
  sendDatesProblem,
  shopNotListed,
  workRequestedDraft,
  wrongStatus,
} from './outsource-rules';

type Db = Prisma.TransactionClient | PrismaService;

/**
 * 0002 AC-17: active, assignable mechanics with no assignment on an In progress ticket, the same
 * meaning as isOccupied (mechanic-workload.ts), counted in one query.
 */
export function countFreeMechanics(db: Db): Promise<number> {
  return db.mechanic.count({
    where: {
      isActive: true,
      assignable: true,
      assignments: {
        none: { repairTicket: { repairStatus: RepairStatus.IN_PROGRESS } },
      },
    },
  });
}

/** The next sequence for a ticket's job: one more than its highest (0038, Value sourcing). */
async function nextSequence(db: Db, ticketId: string): Promise<number> {
  const { _max } = await db.outsourcedJob.aggregate({
    where: { repairTicketId: ticketId },
    _max: { sequence: true },
  });
  return (_max.sequence ?? 0) + 1;
}

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002';

/**
 * Spec 0038: outside shop jobs. Every write locks the ticket row first, then runs the status move
 * through applyStatusMove and writes the job after it, all in one transaction; the partial unique
 * index outsourced_jobs_one_open backs the one open job rule (409 JOB_OPEN).
 */
@Injectable()
export class OutsourcingService {
  private readonly logger = new Logger(OutsourcingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repairs: RepairsService,
    private readonly shops: OutsideShopsService,
    private readonly notifications: NotificationsService,
  ) {}

  // ── Context (0002 AC-15) ────────────────────────────────────────────────────

  async context(id: string, ability: AppAbility) {
    const ticket = await this.readable(id, ability);
    const [list, reasons, freeMechanics, issues, sequence] = await Promise.all([
      this.shops.sourced(),
      this.prisma.lookupValue.findMany({
        where: { list: OUTSOURCE_REASON_LIST, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true },
      }),
      countFreeMechanics(this.prisma),
      this.prisma.repairIssue.findMany({
        where: { repairTicketId: id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { description: true },
      }),
      nextSequence(this.prisma, id),
    ]);
    return {
      shops: list.shops.map((s) => ({
        id: s.id,
        name: s.name,
        contactPerson: s.contactPerson ?? null,
        phone: s.phone ?? null,
        address: s.address ?? null,
      })),
      stale: list.source !== 'vmms',
      reasons,
      freeMechanics,
      workRequestedDraft: workRequestedDraft(issues),
      nextJobOrderNumber: jobOrderNumber(ticket.repairNumber, sequence),
    };
  }

  // ── Send (0002 AC-16 to AC-19) ──────────────────────────────────────────────

  async send(id: string, dto: SendToShopDto, user: Actor, ability: AppAbility) {
    const ticket = await this.readable(id, ability);
    if (!SENDABLE_STATUSES.includes(ticket.repairStatus)) {
      throw wrongStatus(ticket.repairStatus, 'sent to an outside shop');
    }
    assertFresh(ticket, dto.lastUpdatedAt);
    if (dto.authorizedAmount != null && !canHandleJobMoney(ability)) {
      throw amountNeedsMoneyRight();
    }
    const now = new Date();
    const sentAt = new Date(dto.sentAt);
    const expectedAt = new Date(dto.expectedAt);
    const datesProblem = sendDatesProblem(sentAt, expectedAt, now);
    if (datesProblem) throw badOutsource(datesProblem);

    const reason = await this.prisma.lookupValue.findFirst({
      where: { id: dto.reasonId, list: OUTSOURCE_REASON_LIST, isActive: true },
      select: { id: true, name: true },
    });
    if (!reason) throw badOutsource('Pick a reason from the list.');
    // VMMS's live list only: VMMS would refuse the repair event for a shop it doesn't list
    const shop = (await this.shops.live()).find(
      (s) => s.id === dto.vmmsProviderId,
    );
    if (!shop) throw shopNotListed();
    const freeMechanics = await countFreeMechanics(this.prisma);

    const move = findMove(ticket.repairStatus, RepairStatus.OUTSOURCED)!;
    const jobId = randomUUID();
    const reasonNote = dto.reasonNote?.trim() || null;

    const job = await this.prisma.$transaction(async (tx) => {
      // The ticket row lock, then the one open job rule under it
      await tx.$queryRaw`SELECT id FROM repair_tickets WHERE id = ${id}::uuid FOR UPDATE`;
      const open = await tx.outsourcedJob.count({
        where: { repairTicketId: id, state: { in: OPEN_JOB_STATES } },
      });
      if (open > 0) throw jobOpen();

      // AC-18: the mechanics come off first, their rows before the send's
      const release = await releaseMechanics(tx, id, user, now);
      const sequence = await nextSequence(tx, id);
      const number = jobOrderNumber(ticket.repairNumber, sequence);
      const moveAt = stampedAt(now, release.rows);
      const dueRowAt = stampedAt(now, release.rows + 1);

      // AC-16: the move first (its guarded update is the stale check), then the job
      await applyStatusMove(tx, ticket, move, user, null, now, {
        data: { vmmsProviderId: shop.id, outsideShopName: shop.name },
        audit: outsourceEvent(
          'OUTSOURCE_SENT',
          { from: ticket.repairStatus, to: move.to },
          [
            ['shop', shop.name],
            ['outsourceReason', reason.name],
            ['sentAt', sentAt.toISOString()],
            ['expectedAt', expectedAt.toISOString()],
            ['jobOrder', number],
            ['outsourcedJobId', jobId],
          ],
          reasonNote,
        ),
        auditAt: moveAt,
        activityAt: dueRowAt,
      });

      let created: OutsourcedJob;
      try {
        created = await tx.outsourcedJob.create({
          data: {
            id: jobId,
            repairTicketId: id,
            sequence,
            vmmsProviderId: shop.id,
            shopName: shop.name.slice(0, 150),
            reasonId: reason.id,
            reasonName: reason.name,
            reasonNote,
            freeMechanicsAtSend: freeMechanics,
            workRequested: dto.workRequested,
            sentAt,
            expectedAt,
            authorizedAmount: dto.authorizedAmount ?? null,
            sentByUserId: user.sub,
            sentByName: whoName(user),
          },
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw jobOpen();
        throw error;
      }

      // AC-19: the shop's return date is the due date, so BMS and the due alerts follow it
      await setDueAt(
        tx,
        ticket,
        {
          dueAt: expectedAt,
          source: 'OUTSOURCE',
          reason: `Sent to ${shop.name}`,
        },
        user,
        dueRowAt,
      );
      await this.notifications.notify(
        tx,
        personActor(user),
        release.event ? [release.event] : [],
      );
      return created;
    });

    this.logger.log(
      `Ticket ${ticket.repairNumber} sent to ${shop.name} (${jobOrderNumber(ticket.repairNumber, job.sequence)}) by ${user.email}`,
    );
    return {
      job: presentJob(job, ticket.repairNumber, ability),
      ticket: await this.presented(id, ability),
    };
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  /** The ticket, when the caller may read it; 404 otherwise (0038, Security model). */
  private async readable(id: string, ability: AppAbility) {
    const scope = readableTickets(ability);
    const ticket = scope
      ? await this.prisma.repairTicket.findFirst({
          where: { AND: [{ id }, scope] },
          include: ticketInclude,
        })
      : null;
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    return ticket;
  }

  private async presented(id: string, ability: AppAbility) {
    const ticket = await this.prisma.repairTicket.findUniqueOrThrow({
      where: { id },
      include: ticketInclude,
    });
    return this.repairs.present(ticket, ability);
  }
}
