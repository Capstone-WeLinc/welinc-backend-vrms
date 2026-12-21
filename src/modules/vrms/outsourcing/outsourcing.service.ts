import { randomUUID } from 'crypto';
import { subject } from '@casl/ability';
import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { type OutsourcedJob, Prisma, RepairStatus } from '@prisma/client';
import type {
  AppAbility,
  AppAction,
} from '../../../auth/permissions/ability.factory';
import { DENIED } from '../../../auth/permissions/permissions.guard';
import { PrismaService } from '../../../shared/prisma.service';
import { setDueAt } from '../../integrations/bms/set-due-at';
import { OutsideShopsService } from '../../integrations/fleet/outside-shops.service';
import {
  NotificationsService,
  personActor,
} from '../../notifications/notifications.service';
import { AttachmentsService } from '../../attachments/attachments.service';
import { applyStatusMove } from '../apply-status-move';
import {
  type Actor,
  auditData,
  costEvent,
  type CostValues,
  outsourceEvent,
  stampedAt,
  whoName,
} from '../audit-events';
import type {
  ApproveShopJobDto,
  BringBackDto,
  CloseShopJobDto,
  ReturnShopJobDto,
  SendToShopDto,
} from '../dto/outsourcing.dto';
import { ticketTotal } from '../ticket-total';
import { OUTSOURCE_REASON_LIST } from '../lookups/lookup-lists';
import { vehicleOdometerFloor } from '../odometer';
import { releaseMechanics } from '../release-mechanics';
import { RepairsService, ticketInclude } from '../repairs.service';
import { assertFresh } from '../ticket-edits';
import { readableTickets } from '../ticket-access';
import { findMove } from '../ticket-transitions';
import {
  OPEN_JOB_STATES,
  SENDABLE_STATUSES,
  alreadyDecided,
  amountNeedsMoneyRight,
  approvalRuleFor,
  badOutsource,
  canHandleJobMoney,
  jobNotAtShop,
  jobOpen,
  jobOrderNumber,
  noOpenJob,
  presentJob,
  returnDateProblem,
  selfApproval,
  sendDatesProblem,
  shopNotListed,
  workRequestedDraft,
  wrongStatus,
} from './outsource-rules';
import { nearGarage } from './near-garage';
import { buildJobOrderPdf } from './job-order-pdf';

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

/** The ticket's cost record before a change, for the COST_UPDATE row (0038 AC-5). */
function costValues(ticket: {
  partsCost: Prisma.Decimal | null;
  laborCost: Prisma.Decimal | null;
  outsourcedCost: Prisma.Decimal | null;
  totalCost: Prisma.Decimal | null;
  isLumpSum: boolean;
}): CostValues {
  const n = (v: Prisma.Decimal | null) => (v == null ? null : Number(v));
  return {
    partsCost: n(ticket.partsCost),
    laborCost: n(ticket.laborCost),
    outsourcedCost: n(ticket.outsourcedCost),
    totalCost: n(ticket.totalCost),
    isLumpSum: ticket.isLumpSum,
  };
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
    private readonly attachments: AttachmentsService,
  ) {}

  // ── Context (0002 AC-15) ────────────────────────────────────────────────────

  async context(id: string, ability: AppAbility) {
    const ticket = await this.readable(id, ability, 'read');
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
        near: nearGarage(ticket.garage.name, s.address),
      })),
      garageName: ticket.garage.name,
      stale: list.source !== 'vmms',
      reasons,
      freeMechanics,
      workRequestedDraft: workRequestedDraft(issues),
      nextJobOrderNumber: jobOrderNumber(ticket.repairNumber, sequence),
    };
  }

  // ── Send (0002 AC-16 to AC-19) ──────────────────────────────────────────────

  async send(id: string, dto: SendToShopDto, user: Actor, ability: AppAbility) {
    const ticket = await this.readable(id, ability, 'outsource');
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
    // AC-24 and AC-26: the job order after the commit; a failure leaves the send standing
    let jobOrderId: string | null = null;
    try {
      jobOrderId = (await this.storeJobOrder(job.id, user, shop)).id;
    } catch (error) {
      this.logger.warn(
        `Job order for ${jobOrderNumber(ticket.repairNumber, job.sequence)} not stored: ${String(error)}`,
      );
    }
    return {
      job: presentJob(job, ticket.repairNumber, ability, jobOrderId),
      ticket: await this.presented(id, ability),
    };
  }

  // ── Close (0003 AC-32 to AC-40) ─────────────────────────────────────────────

  /**
   * 0003 AC-35: close the job with its receipts and final cost. No approval needed: the job
   * closes, its cost joins the ticket's total and the ticket closes (M11). Approval needed: the
   * job and the ticket wait (M10); the cost joins the total at the approval (0004 AC-43).
   */
  async close(
    id: string,
    dto: CloseShopJobDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const ticket = await this.readable(id, ability, 'outsourceCosts');
    if (ticket.repairStatus !== RepairStatus.OUTSOURCED) {
      throw wrongStatus(ticket.repairStatus, 'closed as a shop job');
    }
    assertFresh(ticket, dto.lastUpdatedAt);
    const now = new Date();
    const returnedAt = new Date(dto.returnedAt);
    const receiptIds = [...new Set(dto.receiptIds)];
    const inspectionNote = dto.inspectionNote?.trim() || null;
    const policy = this.repairs.outsourceApprovalPolicy();
    // 0002 AC-23: at M10 the ticket's shop name follows VMMS's current one
    const shopName = await this.liveShopName(ticket.vmmsProviderId);

    const { job, rule } = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM repair_tickets WHERE id = ${id}::uuid FOR UPDATE`;
      const open = await tx.outsourcedJob.findFirst({
        where: { repairTicketId: id, state: { in: OPEN_JOB_STATES } },
      });
      if (!open) throw noOpenJob();
      if (open.state !== 'AT_SHOP') throw jobNotAtShop();
      const dateProblem = returnDateProblem(returnedAt, open.sentAt, now);
      if (dateProblem) throw badOutsource(dateProblem);
      // AC-35: every receipt is a live RECEIPT already linked to this job
      const linked = await tx.attachment.count({
        where: {
          id: { in: receiptIds },
          repairTicketId: id,
          kind: 'RECEIPT',
          outsourcedJobId: open.id,
          deletedAt: null,
        },
      });
      if (linked !== receiptIds.length) {
        throw badOutsource(
          "A receipt isn't on this shop job. Reload and try again.",
        );
      }

      const authorized =
        open.authorizedAmount == null ? null : Number(open.authorizedAmount);
      const approval = approvalRuleFor(dto.finalCost, authorized, policy);
      const to = approval ? RepairStatus.PENDING_APPROVAL : RepairStatus.CLOSED;
      const move = findMove(RepairStatus.OUTSOURCED, to)!;
      const number = jobOrderNumber(ticket.repairNumber, open.sequence);

      // AC-35, 0038 AC-6: a close with no approval adds the cost to the ticket's total now
      const before = costValues(ticket);
      let after = before;
      if (!approval) {
        const { _sum } = await tx.outsourcedJob.aggregate({
          where: { repairTicketId: id, state: 'CLOSED' },
          _sum: { finalCost: true },
        });
        const outsourcedCost =
          Math.round((Number(_sum.finalCost ?? 0) + dto.finalCost) * 100) / 100;
        after = {
          ...before,
          outsourcedCost,
          totalCost: ticketTotal(
            before.partsCost,
            before.laborCost,
            outsourcedCost,
          ),
        };
      }
      const costAt = stampedAt(now, 2);

      // The move first (its guarded update is the stale check), then the job (0038, Concurrency)
      await applyStatusMove(tx, ticket, move, user, null, now, {
        data: approval
          ? shopName
            ? { outsideShopName: shopName }
            : {}
          : {
              outsourcedCost: after.outsourcedCost,
              totalCost: after.totalCost,
            },
        audit: outsourceEvent(
          'OUTSOURCE_CLOSE_SUBMITTED',
          { from: ticket.repairStatus, to },
          [
            ['shop', open.shopName],
            ['jobOrder', number],
            ['returnedAt', returnedAt.toISOString()],
            ['approvalRule', approval],
            ['outsourcedJobId', open.id],
          ],
          inspectionNote,
        ),
        auditAt: now,
        activityAt: costAt,
        // AC-37: the recurring issue check runs as on any close
        repeatRule: approval ? undefined : this.repairs.repeatRule(),
      });

      const { count } = await tx.outsourcedJob.updateMany({
        where: { id: open.id, state: 'AT_SHOP' },
        data: {
          returnedAt,
          finalCost: dto.finalCost,
          inspectionNote,
          closedByUserId: user.sub,
          closedByName: whoName(user),
          closeSubmittedAt: now,
          approvalRule: approval,
          state: approval ? 'AWAITING_APPROVAL' : 'CLOSED',
          endedAt: approval ? null : now,
          endReason: approval ? null : 'Closed',
        },
      });
      if (count === 0) throw jobNotAtShop();

      // 0038 AC-5: the amounts in their own COST_UPDATE row, never on the status row
      const shopCost = {
        field: 'shopFinalCost',
        before:
          open.finalCost == null ? null : Number(open.finalCost).toFixed(2),
        after: dto.finalCost.toFixed(2),
      };
      const costs = costEvent(before, after, number);
      await tx.auditLog.create({
        data: {
          repairTicketId: id,
          ...auditData(
            user,
            { ...costs, changes: [shopCost, ...costs.changes] },
            costAt,
          ),
        },
      });
      // 0004 AC-44: every approver but the closer hears of it
      await this.notifications.notify(
        tx,
        personActor(user),
        approval
          ? [
              {
                type: 'outsource.approval_needed',
                ticketId: id,
                data: { shop: open.shopName },
              },
            ]
          : [],
      );
      const updated = await tx.outsourcedJob.findUniqueOrThrow({
        where: { id: open.id },
      });
      return { job: updated, rule: approval };
    });

    this.logger.log(
      `Shop job ${jobOrderNumber(ticket.repairNumber, job.sequence)} closed by ${user.email}${rule ? ` (needs approval: ${rule})` : ''}`,
    );
    return {
      ticket: await this.presented(id, ability),
      job: presentJob(job, ticket.repairNumber, ability, null, policy),
      approvalNeeded: rule !== null,
    };
  }

  // ── Approve and return (0004 AC-43 to AC-48) ────────────────────────────────

  /**
   * 0004 AC-43: approve the shop cost. Never the closer (403). The job closes, its cost joins the
   * ticket's total, and the ticket closes with M12, the approver as verifier.
   */
  async approve(
    id: string,
    dto: ApproveShopJobDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const ticket = await this.readable(id, ability, 'outsourceApprove');
    if (ticket.repairStatus !== RepairStatus.PENDING_APPROVAL) {
      throw alreadyDecided();
    }
    assertFresh(ticket, dto.lastUpdatedAt);
    const now = new Date();
    const policy = this.repairs.outsourceApprovalPolicy();

    const job = await this.prisma.$transaction(async (tx) => {
      const waiting = await this.lockWaitingJob(tx, id);
      if (waiting.closedByUserId === user.sub) throw selfApproval();
      const { _sum } = await tx.outsourcedJob.aggregate({
        where: { repairTicketId: id, state: 'CLOSED' },
        _sum: { finalCost: true },
      });
      const before = costValues(ticket);
      const outsourcedCost =
        Math.round(
          (Number(_sum.finalCost ?? 0) + Number(waiting.finalCost ?? 0)) * 100,
        ) / 100;
      const after: CostValues = {
        ...before,
        outsourcedCost,
        totalCost: ticketTotal(
          before.partsCost,
          before.laborCost,
          outsourcedCost,
        ),
      };
      const number = jobOrderNumber(ticket.repairNumber, waiting.sequence);
      const move = findMove(
        RepairStatus.PENDING_APPROVAL,
        RepairStatus.CLOSED,
      )!;
      const costAt = stampedAt(now, 2);

      await applyStatusMove(tx, ticket, move, user, null, now, {
        data: { outsourcedCost, totalCost: after.totalCost },
        audit: outsourceEvent(
          'OUTSOURCE_APPROVED',
          { from: ticket.repairStatus, to: move.to },
          [
            ['shop', waiting.shopName],
            ['jobOrder', number],
            ['approvalRule', waiting.approvalRule],
            ['outsourcedJobId', waiting.id],
          ],
        ),
        auditAt: now,
        activityAt: costAt,
        // 0003 AC-37: the recurring issue check runs as on any close
        repeatRule: this.repairs.repeatRule(),
      });
      const { count } = await tx.outsourcedJob.updateMany({
        where: { id: waiting.id, state: 'AWAITING_APPROVAL' },
        data: {
          state: 'CLOSED',
          approvedByUserId: user.sub,
          approvedByName: whoName(user),
          approvedAt: now,
          endedAt: now,
          endReason: 'Approved',
        },
      });
      if (count === 0) throw alreadyDecided();
      await tx.auditLog.create({
        data: {
          repairTicketId: id,
          ...auditData(user, costEvent(before, after, number), costAt),
        },
      });
      // 0004 AC-46: the closer and the sender hear of it
      await this.notifications.notify(tx, personActor(user), [
        {
          type: 'outsource.approved',
          ticketId: id,
          data: { shop: waiting.shopName },
        },
      ]);
      return tx.outsourcedJob.findUniqueOrThrow({ where: { id: waiting.id } });
    });

    this.logger.log(
      `Shop job ${jobOrderNumber(ticket.repairNumber, job.sequence)} approved by ${user.email}`,
    );
    return {
      ticket: await this.presented(id, ability),
      job: presentJob(job, ticket.repairNumber, ability, null, policy),
    };
  }

  /**
   * 0004 AC-45: return the close to the closer with a reason. The job goes back to the shop state
   * with its receipts and close fields kept as the next submission's start; the ticket moves with
   * M13 back to Outsourced. The truck is back, so no due alerts follow (0002 AC-21).
   */
  async returnJob(
    id: string,
    dto: ReturnShopJobDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const ticket = await this.readable(id, ability, 'outsource');
    if (ticket.repairStatus !== RepairStatus.PENDING_APPROVAL) {
      throw alreadyDecided();
    }
    assertFresh(ticket, dto.lastUpdatedAt);
    const now = new Date();
    const reason = dto.reason.trim();
    // 0002 AC-23: at M13 the ticket's shop name follows VMMS's current one
    const shopName = await this.liveShopName(ticket.vmmsProviderId);

    const job = await this.prisma.$transaction(async (tx) => {
      const waiting = await this.lockWaitingJob(tx, id);
      const move = findMove(
        RepairStatus.PENDING_APPROVAL,
        RepairStatus.OUTSOURCED,
      )!;
      await applyStatusMove(tx, ticket, move, user, null, now, {
        data: shopName ? { outsideShopName: shopName } : {},
        audit: outsourceEvent(
          'OUTSOURCE_RETURNED',
          { from: ticket.repairStatus, to: move.to },
          [
            ['shop', waiting.shopName],
            ['jobOrder', jobOrderNumber(ticket.repairNumber, waiting.sequence)],
            ['outsourcedJobId', waiting.id],
          ],
          reason,
        ),
        auditAt: now,
      });
      const { count } = await tx.outsourcedJob.updateMany({
        where: { id: waiting.id, state: 'AWAITING_APPROVAL' },
        data: {
          state: 'AT_SHOP',
          returnedCount: { increment: 1 },
          lastReturnReason: reason,
        },
      });
      if (count === 0) throw alreadyDecided();
      // 0004 AC-46: the closer hears of it, with the reason
      await this.notifications.notify(tx, personActor(user), [
        {
          type: 'outsource.returned',
          ticketId: id,
          data: { shop: waiting.shopName, reason },
        },
      ]);
      return tx.outsourcedJob.findUniqueOrThrow({ where: { id: waiting.id } });
    });

    this.logger.log(
      `Shop job ${jobOrderNumber(ticket.repairNumber, job.sequence)} returned by ${user.email}`,
    );
    return {
      ticket: await this.presented(id, ability),
      job: presentJob(
        job,
        ticket.repairNumber,
        ability,
        null,
        this.repairs.outsourceApprovalPolicy(),
      ),
    };
  }

  // ── Bring back in house (0002 AC-29, AC-30) ─────────────────────────────────

  /**
   * 0002 AC-29: the shop can't do it. The job at the shop ends as PULLED_BACK (a ticket with no
   * open job just moves, 0038 AC-7), the ticket moves with M15 to Open with the shop cleared, and
   * the due date is worked out again by the priority and issue rule.
   */
  async bringBack(
    id: string,
    dto: BringBackDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const ticket = await this.readable(id, ability, 'outsource');
    if (ticket.repairStatus !== RepairStatus.OUTSOURCED) {
      throw wrongStatus(ticket.repairStatus, 'brought back in house');
    }
    assertFresh(ticket, dto.lastUpdatedAt);
    const now = new Date();
    const reason = dto.reason.trim();
    const move = findMove(RepairStatus.OUTSOURCED, RepairStatus.OPEN)!;

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM repair_tickets WHERE id = ${id}::uuid FOR UPDATE`;
      const open = await tx.outsourcedJob.findFirst({
        where: { repairTicketId: id, state: { in: OPEN_JOB_STATES } },
      });
      if (open && open.state !== 'AT_SHOP') throw jobNotAtShop();

      await applyStatusMove(tx, ticket, move, user, null, now, {
        // VMMS hears OPEN, which it accepts after OUTSOURCED
        data: { vmmsProviderId: null, outsideShopName: null },
        audit: outsourceEvent(
          'OUTSOURCE_BROUGHT_BACK',
          { from: ticket.repairStatus, to: move.to },
          open
            ? [
                ['shop', open.shopName],
                [
                  'jobOrder',
                  jobOrderNumber(ticket.repairNumber, open.sequence),
                ],
                ['outsourcedJobId', open.id],
              ]
            : [['shop', ticket.outsideShopName]],
          reason,
        ),
        auditAt: now,
      });
      if (open) {
        const { count } = await tx.outsourcedJob.updateMany({
          where: { id: open.id, state: 'AT_SHOP' },
          data: { state: 'PULLED_BACK', endedAt: now, endReason: reason },
        });
        if (count === 0) throw jobNotAtShop();
      }
      // The shop's date no longer holds: the priority and issue rule again
      await this.repairs.recomputeDueAt(tx, id, {
        trigger: 'BROUGHT_BACK',
        actor: user,
        now,
        at: stampedAt(now, 1),
        includeOutsource: true,
      });
      await this.notifications.notify(tx, personActor(user), []);
    });

    this.logger.log(
      `Ticket ${ticket.repairNumber} brought back in house by ${user.email}`,
    );
    return { ticket: await this.presented(id, ability) };
  }

  // ── Job order (0002 AC-24 to AC-27) ─────────────────────────────────────────

  /** AC-26: Retry. Idempotent: the stored file answers as it is, never rebuilt (AC-27). */
  async jobOrder(id: string, user: Actor, ability: AppAbility) {
    await this.readable(id, ability, 'outsource');
    const job = await this.prisma.outsourcedJob.findFirst({
      where: { repairTicketId: id, state: { in: OPEN_JOB_STATES } },
      select: { id: true, vmmsProviderId: true },
    });
    if (!job) throw new NotFoundException('This ticket has no open shop job.');
    // The contact lines come from VMMS when it answers; blank lines otherwise
    const shop = await this.shops
      .list()
      .then((l) => l.shops.find((s) => s.id === job.vmmsProviderId) ?? null)
      .catch(() => null);
    const row = await this.storeJobOrder(job.id, user, shop);
    return {
      attachment: {
        id: row.id,
        kind: row.kind,
        fileName: row.fileName,
        createdAt: row.createdAt.toISOString(),
      },
    };
  }

  /** Builds the PDF from the job as sent and stores it once (AC-24, AC-25, AC-27). */
  private async storeJobOrder(
    jobId: string,
    user: Actor,
    shop: {
      contactPerson?: string | null;
      phone?: string | null;
      address?: string | null;
    } | null,
  ) {
    const job = await this.prisma.outsourcedJob.findUniqueOrThrow({
      where: { id: jobId },
      include: {
        repairTicket: {
          select: {
            id: true,
            repairNumber: true,
            vehicleId: true,
            garage: { select: { name: true } },
            vehicle: {
              select: {
                plateNumber: true,
                model: true,
                vehicleType: { select: { name: true } },
              },
            },
          },
        },
      },
    });
    const ticket = job.repairTicket;
    const number = jobOrderNumber(ticket.repairNumber, job.sequence);
    const existing = await this.prisma.attachment.findFirst({
      where: { outsourcedJobId: job.id, kind: 'JOB_ORDER', deletedAt: null },
    });
    if (existing) return existing;
    const body = await buildJobOrderPdf({
      number,
      sentAt: job.sentAt,
      garageName: ticket.garage.name,
      shop: {
        name: job.shopName,
        contactPerson: shop?.contactPerson ?? null,
        phone: shop?.phone ?? null,
        address: shop?.address ?? null,
      },
      truck: {
        plate: ticket.vehicle.plateNumber,
        model: ticket.vehicle.model,
        type: ticket.vehicle.vehicleType?.name ?? null,
        odometerKm: await vehicleOdometerFloor(this.prisma, ticket.vehicleId),
      },
      repairNumber: ticket.repairNumber,
      workRequested: job.workRequested,
      expectedAt: job.expectedAt,
      authorizedAmount:
        job.authorizedAmount == null ? null : Number(job.authorizedAmount),
      sentByName: job.sentByName,
    });
    return this.attachments.storeGeneratedFile({
      ticketId: ticket.id,
      kind: 'JOB_ORDER',
      outsourcedJobId: job.id,
      fileName: `${number}.pdf`,
      mimeType: 'application/pdf',
      body,
      actor: user,
      audit: outsourceEvent('JOB_ORDER_CREATED', null, [
        ['jobOrder', number],
        ['outsourcedJobId', job.id],
      ]),
    });
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  /** The ticket row lock, then its job awaiting approval; 409 when someone already decided it. */
  private async lockWaitingJob(tx: Prisma.TransactionClient, id: string) {
    await tx.$queryRaw`SELECT id FROM repair_tickets WHERE id = ${id}::uuid FOR UPDATE`;
    const waiting = await tx.outsourcedJob.findFirst({
      where: { repairTicketId: id, state: 'AWAITING_APPROVAL' },
    });
    if (!waiting) throw alreadyDecided();
    return waiting;
  }

  /**
   * 0002 AC-23: VMMS matches shops by name, so M10 and M13 refresh the ticket's shop name from
   * VMMS's live list; null (keep the name) when VMMS doesn't answer or no longer lists the shop.
   */
  private async liveShopName(
    vmmsProviderId: string | null,
  ): Promise<string | null> {
    if (!vmmsProviderId) return null;
    try {
      const shop = (await this.shops.live()).find(
        (s) => s.id === vmmsProviderId,
      );
      return shop?.name ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The ticket, when the caller may read it; 404 otherwise (0038, Security model). Then the
   * route's own action on it (spec 0046, Coverage: outside shop actions are checked on the ticket).
   */
  private async readable(
    id: string,
    ability: AppAbility,
    action: AppAction = 'read',
  ) {
    const scope = readableTickets(ability);
    const ticket = scope
      ? await this.prisma.repairTicket.findFirst({
          where: { AND: [{ id }, scope] },
          include: ticketInclude,
        })
      : null;
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    if (!ability.can(action, subject('RepairTicket', ticket))) {
      throw new ForbiddenException(DENIED);
    }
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
