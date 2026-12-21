import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, RepairStatus } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';
import { SettingsService } from '../../../settings/settings.service';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  auditData,
  createdEvent,
  retirementDecidedEvent,
  stampedAt,
  systemActor,
} from '../../vrms/audit-events';
import { recomputeDueAt } from '../../vrms/due-dates';
import { findOpenTicket } from '../../vrms/open-ticket';
import {
  generateRepairNumber,
  isRepairNumberCollision,
} from '../../vrms/repair-number';
import { CHANGE_REASON, queueBmsRepairUpdate } from '../bms/bms-repair-updates';
import { payloadHash } from '../referrals/referral-intake';
import { queueVmmsRepairEvent } from '../vmms-repair-events';
import type { RetirementDecisionDto } from './retirement-decision.dto';

export type RetirementDecisionAnswer = {
  requestId: string;
  status: 'APPROVED' | 'DECLINED';
  newRepairTicketNumber: string | null;
  duplicate: boolean;
};

const VMMS = systemActor('VMMS');

/**
 * Spec 0029 (child 0005), AC-28, route 16: VMMS's answer to a retirement request. The eventId is
 * the duplicate key: a resend with the same body answers the stored answer, a changed body is
 * refused. Approved: VMMS deactivated the truck and closed its own record, so VRMS sends nothing
 * more. Declined: VRMS opens a new ticket on the truck, linked to the old one, and queues its
 * OPENED before the old ticket's COMPLETED, so VMMS never sees the truck without an open repair.
 */
@Injectable()
export class RetirementDecisionsService {
  private readonly logger = new Logger(RetirementDecisionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
  ) {}

  async receive(
    dto: RetirementDecisionDto,
    rawBody: unknown,
    now = new Date(),
  ): Promise<RetirementDecisionAnswer> {
    const hash = payloadHash(rawBody);
    const seen = await this.existing(dto.eventId, hash);
    if (seen) return seen;

    // A repair number collision aborts the transaction, so the whole decision runs again once
    for (let attempt = 0; ; attempt++) {
      try {
        const answer = await this.prisma.$transaction((tx) =>
          this.decide(tx, dto, hash, now),
        );
        this.logger.log(
          `Retirement ${dto.requestId} ${dto.decision} by VMMS` +
            (answer.newRepairTicketNumber
              ? `, follow up ${answer.newRepairTicketNumber}`
              : ''),
        );
        return answer;
      } catch (error) {
        if (isRepairNumberCollision(error) && attempt === 0) continue;
        if (isRepairNumberCollision(error)) {
          throw new InternalServerErrorException(
            'Could not open the follow up ticket. Retry.',
          );
        }
        // Two copies of one event raced; the first won, so answer as a resend
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          const raced = await this.existing(dto.eventId, hash);
          if (raced) return raced;
        }
        throw error;
      }
    }
  }

  private async decide(
    tx: Prisma.TransactionClient,
    dto: RetirementDecisionDto,
    hash: string,
    now: Date,
  ): Promise<RetirementDecisionAnswer> {
    // The request row, locked, so two decisions for it apply one after the other
    const [request] = await tx.$queryRaw<
      { id: string; status: string; repairTicketId: string }[]
    >`
      SELECT id, status::text AS status, repair_ticket_id AS "repairTicketId"
      FROM retirement_requests
      WHERE id = ${dto.requestId}::uuid
      FOR UPDATE
    `;
    if (!request) throw requestNotFound();
    if (request.status !== 'WAITING') throw alreadyDecided();

    const reason = dto.reason?.trim() || null;
    await tx.retirementRequest.update({
      where: { id: request.id },
      data: {
        status: dto.decision,
        decisionReason: reason,
        decidedAt: now,
        decisionEventId: dto.eventId,
        receivedPayloadHash: hash,
      },
    });

    const followUp =
      dto.decision === 'DECLINED'
        ? await this.openFollowUp(tx, request.repairTicketId, now)
        : null;

    // On the old ticket, after the new ticket's own rows
    await tx.auditLog.create({
      data: {
        repairTicketId: request.repairTicketId,
        ...auditData(
          VMMS,
          retirementDecidedEvent(
            dto.decision,
            reason,
            followUp?.repairNumber ?? null,
          ),
          stampedAt(now, 2),
        ),
      },
    });
    await this.notifications.notify(tx, { userId: null, name: 'VMMS' }, [
      {
        type: 'retirement.decided',
        ticketId: request.repairTicketId,
        data: {
          decision: dto.decision,
          reason,
          newRepairNumber: followUp?.repairNumber ?? null,
        },
      },
    ]);
    return {
      requestId: dto.requestId,
      status: dto.decision,
      newRepairTicketNumber: followUp?.repairNumber ?? null,
      duplicate: false,
    };
  }

  /**
   * Declined: a new Open ticket on the truck that links the old one, with no driver and the old
   * ticket's issues to look at again. Its OPENED is queued first; the old ticket's COMPLETED
   * waits on it. A truck that somehow has an open ticket already gets none, only the COMPLETED.
   */
  private async openFollowUp(
    tx: Prisma.TransactionClient,
    oldId: string,
    now: Date,
  ): Promise<{ id: string; repairNumber: string } | null> {
    const old = await tx.repairTicket.findUniqueOrThrow({
      where: { id: oldId },
      select: {
        id: true,
        repairNumber: true,
        vehicleId: true,
        garageId: true,
        odometer: true,
        closingOdometer: true,
        priority: true,
        accountType: true,
        corporation: true,
        issues: {
          orderBy: { createdAt: 'asc' },
          select: { description: true, categoryId: true },
        },
      },
    });
    // The truck's lock, as create takes it, so a new ticket can't race this one
    await tx.$queryRaw`SELECT id FROM vehicles WHERE id = ${old.vehicleId}::uuid FOR UPDATE`;
    const open = await findOpenTicket(tx, old.vehicleId);
    if (open) {
      await queueVmmsRepairEvent(tx, old.id, 'COMPLETED');
      return null;
    }

    const created = await tx.repairTicket.create({
      data: {
        repairNumber: generateRepairNumber(),
        vehicleId: old.vehicleId,
        driverId: null,
        garageId: old.garageId,
        odometer: old.closingOdometer ?? old.odometer,
        repairStatus: RepairStatus.OPEN,
        priority: old.priority,
        accountType: old.accountType,
        corporation: old.corporation,
        previousTicketId: old.id,
        lastActivityAt: stampedAt(now, 1),
        statusChangedAt: now,
        issues: {
          create: old.issues.map((issue) => ({
            description: issue.description,
            categoryId: issue.categoryId,
          })),
        },
        auditLogs: {
          create: [
            auditData(
              VMMS,
              {
                ...createdEvent(),
                note: `VMMMS declined retiring the truck; follows ${old.repairNumber}`,
              },
              now,
            ),
          ],
        },
      },
      select: { id: true, repairNumber: true },
    });

    const opened = await queueVmmsRepairEvent(tx, created.id, 'OPENED');
    await recomputeDueAt(tx, created.id, this.settings, {
      trigger: 'CREATE',
      actor: VMMS,
      now,
      at: stampedAt(now, 1),
      skipBmsUpdate: true,
    });
    await queueBmsRepairUpdate(tx, created.id, CHANGE_REASON.opened);
    await queueVmmsRepairEvent(tx, old.id, 'COMPLETED', {
      waitsForId: 'deliveryId' in opened ? opened.deliveryId : undefined,
    });
    return created;
  }

  private async existing(
    eventId: string,
    hash: string,
  ): Promise<RetirementDecisionAnswer | null> {
    const row = await this.prisma.retirementRequest.findUnique({
      where: { decisionEventId: eventId },
      select: {
        id: true,
        status: true,
        receivedPayloadHash: true,
        repairTicket: {
          select: {
            followUpTickets: {
              orderBy: { createdAt: 'asc' },
              take: 1,
              select: { repairNumber: true },
            },
          },
        },
      },
    });
    if (!row || row.status === 'WAITING' || row.status === 'CANCELLED') {
      return null;
    }
    if (row.receivedPayloadHash !== hash) {
      throw new ConflictException({
        statusCode: 409,
        code: 'EVENT_ID_REUSED',
        message: 'This eventId was already received with a different body.',
      });
    }
    return {
      requestId: row.id,
      status: row.status,
      newRepairTicketNumber:
        row.status === 'DECLINED'
          ? (row.repairTicket.followUpTickets[0]?.repairNumber ?? null)
          : null,
      duplicate: true,
    };
  }
}

const requestNotFound = () =>
  new NotFoundException({
    statusCode: 404,
    code: 'RETIREMENT_REQUEST_NOT_FOUND',
    message: 'VRMS sent no retirement request with this id. Don’t retry.',
  });

const alreadyDecided = () =>
  new ConflictException({
    statusCode: 409,
    code: 'RETIREMENT_ALREADY_DECIDED',
    message: 'This retirement request already has a decision.',
  });
