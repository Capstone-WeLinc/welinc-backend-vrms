import { subject } from '@casl/ability';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { RepairStatus, type Prisma } from '@prisma/client';
import { TICKET_ON_HOLD } from './holds/hold-rules';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { queueExpediteAnswer } from '../integrations/bms/expedite-answers';
import { setDueAt } from '../integrations/bms/set-due-at';
import {
  type Actor,
  auditData,
  expediteDecidedEvent,
  stampedAt,
  whoName,
} from './audit-events';
import type {
  AcceptExpediteDto,
  DeclineExpediteDto,
  ExpediteRequestListResponse,
} from './dto/expedite-decisions.dto';
import { assertManualDueAt, moveShopJobWithDueAt } from './due-dates';
import { expediteView, requestSelect } from './expedite-views';
import { RepairsService, ticketInclude } from './repairs.service';
import { STALE_TICKET } from './ticket-knowledge';
import { stampEdit } from './ticket-edits';
import { assertTicketAction, pickedGarageFilter } from './ticket-access';
import {
  NotificationsService,
  personActor,
} from '../notifications/notifications.service';
import { publish, queueMessage } from '../notifications/notify-channel';

// Spec 0029 (child 0003), AC-18 and AC-19: the waiting BMS expedite requests, and a person's
// answer to one. Routes check integration.respond. Locks go ticket first, then the request, the
// same order as intake and the auto decline on close, so they can't deadlock.

const STALE = { statusCode: 409, code: 'STALE', message: STALE_TICKET };

const alreadyDecided = () =>
  new ConflictException({
    statusCode: 409,
    code: 'EXPEDITE_ALREADY_DECIDED',
    message: 'This request was already answered.',
  });

const LIST_LIMIT = 50;

@Injectable()
export class ExpediteDecisionsService {
  private readonly logger = new Logger(ExpediteDecisionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repairs: RepairsService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * AC-18: every waiting request, oldest first, for the Admin dashboard. Spec 0046, Coverage: a
   * limited holder sees the requests on their garages' tickets.
   */
  async listWaiting(
    ability: AppAbility,
    picked?: string,
  ): Promise<ExpediteRequestListResponse> {
    // AC-12: the top bar's picked garage narrows it
    const garageId = pickedGarageFilter(ability, picked);
    const where: Prisma.ExpediteRequestWhereInput = {
      status: 'WAITING',
      ...(garageId ? { repairTicket: { garageId } } : {}),
    };
    const [rows, waitingCount] = await Promise.all([
      this.prisma.expediteRequest.findMany({
        where,
        orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
        take: LIST_LIMIT,
        select: requestSelect,
      }),
      this.prisma.expediteRequest.count({ where }),
    ]);
    return { items: rows.map(expediteView), waitingCount };
  }

  /**
   * AC-19: raises the ticket's priority through spec 0019's edit path (the guarded stamp first,
   * one TICKET_EDITED row), sets the due date through setDueAt when one is given, and queues
   * the answer, all in one transaction.
   */
  async accept(
    id: string,
    dto: AcceptExpediteDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const request = await this.waiting(id);
    const ticket = await this.readableTicket(request.repairTicketId, ability);
    if (ticket.updatedAt.toISOString() !== dto.updatedAt) {
      throw new ConflictException(STALE);
    }
    // Spec 0049, AC-12: a date can't land on a held ticket; an accept with no date can
    if (dto.dueAt && ticket.repairStatus === RepairStatus.ON_HOLD) {
      throw new ConflictException(TICKET_ON_HOLD);
    }
    const note = `Expedite ${request.jobOrderNumber}`;
    let dueAt = dto.dueAt ? new Date(dto.dueAt) : ticket.dueAt;
    const now = new Date();
    // Spec 0048, AC-23: a new date is a hand set one, so it must be after now
    if (dueAt && dto.dueAt && ticket.dueAt?.getTime() !== dueAt.getTime()) {
      assertManualDueAt(dueAt, now);
    }
    // EXPEDITE_ACCEPTED, then the priority row, then the due date row, 1 ms apart
    const lastAt = stampedAt(now, 2);
    await this.prisma.$transaction(async (tx) => {
      try {
        await stampEdit(
          tx,
          ticket,
          user,
          now,
          { priority: dto.priority },
          lastAt,
        );
      } catch (error) {
        if (error instanceof ConflictException)
          throw new ConflictException(STALE);
        throw error;
      }
      await this.lockWaiting(tx, id);
      await tx.auditLog.create({
        data: {
          repairTicketId: ticket.id,
          ...auditData(
            user,
            expediteDecidedEvent('ACCEPTED', request.jobOrderNumber, null),
            now,
          ),
        },
      });
      // Spec 0019's TICKET_EDITED row, with the one field this answer changes
      if (ticket.priority !== dto.priority) {
        await tx.auditLog.create({
          data: {
            repairTicketId: ticket.id,
            ...auditData(
              user,
              {
                action: 'TICKET_EDITED',
                changes: [
                  {
                    field: 'priority',
                    before: ticket.priority,
                    after: dto.priority,
                  },
                ],
                note,
              },
              stampedAt(now, 1),
            ),
          },
        });
      }
      if (dto.dueAt) {
        // Spec 0038 (0002 AC-20): a truck at a shop keeps the shop's date, and the job's expected return moves too
        const source = await moveShopJobWithDueAt(
          tx,
          ticket.id,
          new Date(dto.dueAt),
        );
        await setDueAt(
          tx,
          ticket,
          { dueAt, source, reason: note },
          user,
          stampedAt(now, 2),
        );
      } else if (ticket.priority !== dto.priority) {
        // Spec 0030, AC-5: one due date write only. With no date given, a new priority works
        // an automatic date out again from the ticket as read inside this transaction
        await this.repairs.recomputeDueAt(tx, ticket.id, {
          trigger: { expedite: request.jobOrderNumber },
          actor: user,
          now,
          at: stampedAt(now, 2),
        });
        const fresh = await tx.repairTicket.findUniqueOrThrow({
          where: { id: ticket.id },
          select: { dueAt: true },
        });
        dueAt = fresh.dueAt;
      }
      await tx.expediteRequest.update({
        where: { id },
        data: {
          status: 'ACCEPTED',
          newPriority: dto.priority,
          newDueAt: dto.dueAt ? dueAt : null,
          decidedByUserId: user.sub,
          decidedByName: whoName(user),
          decidedAt: now,
        },
      });
      await publish(tx, [queueMessage('expedite')]);
      // Spec 0031, AC-31: a raised priority and a new date reach each mechanic as one item
      await this.notifications.notify(
        tx,
        personActor(user),
        ticket.priority !== dto.priority
          ? [
              {
                type: 'ticket.priority_changed',
                ticketId: ticket.id,
                data: { priority: dto.priority, oldPriority: ticket.priority },
              },
            ]
          : [],
      );
      await queueExpediteAnswer(tx, {
        requestId: id,
        repairTicketId: ticket.id,
        repairTicketNumber: ticket.repairNumber,
        decision: 'ACCEPTED',
        reason: null,
        priority: dto.priority,
        expectedReturnAt: dueAt,
      });
    });
    this.logger.log(
      `Expedite ${request.jobOrderNumber} on ${ticket.repairNumber} accepted by ${user.email}`,
    );
    return this.presented(ticket.id, ability);
  }

  /** AC-19: declined with a reason, and BMS is told in the same transaction. */
  async decline(
    id: string,
    dto: DeclineExpediteDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const request = await this.waiting(id);
    const ticket = await this.readableTicket(request.repairTicketId, ability);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      // The ticket's row lock first. Raw SQL so the ticket's updatedAt stays: a decline edits
      // nothing on it, and moving it would make every open edit dialog stale
      await tx.$executeRaw`
        UPDATE repair_tickets SET last_activity_at = ${now}
        WHERE id = ${ticket.id}::uuid
      `;
      await this.lockWaiting(tx, id);
      await tx.expediteRequest.update({
        where: { id },
        data: {
          status: 'DECLINED',
          responseReason: dto.reason,
          decidedByUserId: user.sub,
          decidedByName: whoName(user),
          decidedAt: now,
        },
      });
      await publish(tx, [queueMessage('expedite')]);
      await tx.auditLog.create({
        data: {
          repairTicketId: ticket.id,
          ...auditData(
            user,
            expediteDecidedEvent(
              'DECLINED',
              request.jobOrderNumber,
              dto.reason,
            ),
            now,
          ),
        },
      });
      await queueExpediteAnswer(tx, {
        requestId: id,
        repairTicketId: ticket.id,
        repairTicketNumber: ticket.repairNumber,
        decision: 'DECLINED',
        reason: dto.reason,
        priority: null,
        expectedReturnAt: null,
      });
    });
    this.logger.log(
      `Expedite ${request.jobOrderNumber} on ${ticket.repairNumber} declined by ${user.email}`,
    );
    return this.presented(ticket.id, ability);
  }

  /** The checks outside the transaction: 404, then 409 when already answered. */
  private async waiting(id: string) {
    const request = await this.prisma.expediteRequest.findUnique({
      where: { id },
      select: { status: true, repairTicketId: true, jobOrderNumber: true },
    });
    if (!request) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'EXPEDITE_NOT_FOUND',
        message: 'This expedite request was not found.',
      });
    }
    if (request.status !== 'WAITING') throw alreadyDecided();
    return request;
  }

  /** The same check under the row lock, so two Admins can't both answer it. */
  private async lockWaiting(tx: Prisma.TransactionClient, id: string) {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM expedite_requests WHERE id = ${id}::uuid FOR UPDATE
    `;
    if (rows[0]?.status !== 'WAITING') throw alreadyDecided();
  }

  private async readableTicket(id: string, ability: AppAbility) {
    const ticket = await this.prisma.repairTicket.findUniqueOrThrow({
      where: { id },
      include: ticketInclude,
    });
    if (!ability.can('read', subject('RepairTicket', ticket))) {
      throw new ForbiddenException(
        'You are not assigned to this repair ticket',
      );
    }
    // Spec 0046, Coverage: answering is checked on the ticket, so only for the caller's garages
    assertTicketAction(ability, ticket, 'respond');
    return ticket;
  }

  private async presented(id: string, ability: AppAbility) {
    const updated = await this.prisma.repairTicket.findUniqueOrThrow({
      where: { id },
      include: ticketInclude,
    });
    return this.repairs.present(updated, ability);
  }
}
