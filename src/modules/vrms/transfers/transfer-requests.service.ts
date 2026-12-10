import { subject } from '@casl/ability';
import { accessibleBy } from '@casl/prisma';
import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { DENIED } from '../../../auth/permissions/permissions.guard';
import { PrismaService } from '../../../shared/prisma.service';
import {
  NotificationsService,
  personActor,
} from '../../notifications/notifications.service';
import {
  type Actor,
  auditData,
  transferApprovedEvent,
  transferCancelledEvent,
  transferRejectedEvent,
  transferRequestedEvent,
  whoName,
} from '../audit-events';
import type {
  ApproveTransferDto,
  CreateTransferRequestDto,
  RejectTransferDto,
  TransferQueueResponse,
} from '../dto/transfer-requests.dto';
import { pickedTicketWhere } from '../ticket-access';
import { RepairsService, ticketInclude } from '../repairs.service';
import {
  TRANSFERABLE_STATUSES,
  TRANSFER_REASON_LIST,
  badTransfer,
  candidateProblem,
  cleanNote,
  needsReplacement,
  noteProblem,
  ownTransfer,
  transferDecided,
  transferNotAllowed,
  transferNotFound,
  transferPending,
} from './transfer-rules';
import { transferSubject } from './transfer-views';
import { endClocks } from '../time-log/clock-writes';

type Tx = Prisma.TransactionClient;

const LIST_LIMIT = 50;

const candidateSelect = {
  id: true,
  name: true,
  authUserId: true,
  isActive: true,
  assignable: true,
} satisfies Prisma.MechanicSelect;

/**
 * Spec 0034: transfer requests. A mechanic on the ticket asks (ticket.work); someone holding
 * ticket.assign approves with a replacement or rejects; the requester may withdraw. Every write
 * locks the ticket row first, then the request (the order the automatic close in
 * applyStatusMove, the mechanics edit and the release use), and runs its audit row and
 * notifications in the same transaction.
 */
@Injectable()
export class TransferRequestsService {
  private readonly logger = new Logger(TransferRequestsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repairs: RepairsService,
    private readonly notifications: NotificationsService,
  ) {}

  // ── Ask (AC-1 to AC-3) ──────────────────────────────────────────────────────

  async request(
    ticketId: string,
    dto: CreateTransferRequestDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const ticket = await this.readableTicket(ticketId, ability);
    const spot = ticket.assignments.find(
      (a) => a.mechanic.authUserId === user.sub,
    );
    if (!spot || !ability.can('work', subject('RepairTicket', ticket))) {
      throw new ForbiddenException(
        'Only a mechanic on this ticket can ask for a transfer.',
      );
    }
    if (!TRANSFERABLE_STATUSES.includes(ticket.repairStatus)) {
      throw transferNotAllowed();
    }
    if (ticket.transferRequests.length > 0) throw transferPending();

    const reason = await this.prisma.lookupValue.findFirst({
      where: { id: dto.reasonId, list: TRANSFER_REASON_LIST, isActive: true },
      select: { id: true, name: true, nameKey: true },
    });
    if (!reason) throw badTransfer('Pick a reason from the list.');
    const note = cleanNote(dto.note);
    const notePro = noteProblem(reason.nameKey, note);
    if (notePro) throw badTransfer(notePro);

    const onTicket = ticket.assignments.map((a) => a.mechanicId);
    const suggested = dto.suggestedMechanicId
      ? await this.prisma.mechanic.findUnique({
          where: { id: dto.suggestedMechanicId },
          select: candidateSelect,
        })
      : null;
    if (dto.suggestedMechanicId) {
      const problem = candidateProblem(
        suggested,
        spot.mechanicId,
        onTicket,
        null,
      );
      if (problem) throw badTransfer(problem);
    }

    const now = new Date();
    try {
      await this.prisma.$transaction(async (tx) => {
        // The ticket row lock, only while it is still transferable. Raw SQL so updatedAt stays:
        // asking edits nothing, and moving it would make every open edit dialog stale
        const locked = await tx.$executeRaw`
          UPDATE repair_tickets SET last_activity_at = ${now}
          WHERE id = ${ticket.id}::uuid
            AND repair_status::text IN (${Prisma.join([...TRANSFERABLE_STATUSES])})
        `;
        if (locked === 0) throw transferNotAllowed();
        const stillOn = await tx.ticketAssignment.count({
          where: { repairTicketId: ticket.id, mechanicId: spot.mechanicId },
        });
        if (stillOn === 0) {
          throw new ForbiddenException(
            'Only a mechanic on this ticket can ask for a transfer.',
          );
        }
        const waiting = await tx.transferRequest.count({
          where: { repairTicketId: ticket.id, status: 'PENDING' },
        });
        if (waiting > 0) throw transferPending();

        await tx.transferRequest.create({
          data: {
            repairTicketId: ticket.id,
            mechanicId: spot.mechanicId,
            requestedByUserId: user.sub,
            requestedByName: whoName(user),
            reasonId: reason.id,
            note,
            suggestedMechanicId: suggested?.id ?? null,
            createdAt: now,
          },
        });
        await tx.auditLog.create({
          data: {
            repairTicketId: ticket.id,
            ...auditData(
              user,
              transferRequestedEvent(
                whoName(user),
                reason.name,
                suggested?.name ?? null,
                note,
              ),
              now,
            ),
          },
        });
        // AC-11: everyone holding ticket.assign, the requester skipped as the actor
        await this.notifications.notify(tx, personActor(user), [
          {
            type: 'transfer.requested',
            ticketId: ticket.id,
            data: { reason: reason.name },
          },
        ]);
      });
    } catch (error) {
      // AC-3: the partial unique index is the backstop for a race the lock already orders
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw transferPending();
      }
      throw error;
    }
    this.logger.log(
      `Transfer requested on ${ticket.repairNumber} by ${user.email}`,
    );
    return this.presented(ticket.id, ability);
  }

  // ── Approve (AC-5, AC-9, AC-10) ─────────────────────────────────────────────

  async approve(
    id: string,
    dto: ApproveTransferDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const request = await this.waiting(id);
    const ticket = await this.readableTicket(request.repairTicketId, ability);
    if (!ability.can('decide', transferSubject(request))) throw ownTransfer();
    // Spec 0046, Coverage: deciding is assigning, so it needs assign on this ticket's garage
    if (!ability.can('assign', subject('RepairTicket', ticket))) {
      throw new ForbiddenException(DENIED);
    }

    const now = new Date();
    let replacementName: string | null = null;
    await this.prisma.$transaction(async (tx) => {
      // The ticket row lock first; the mechanics change, so updatedAt moves (an open edit
      // dialog on the ticket goes stale)
      await tx.repairTicket.update({
        where: { id: ticket.id },
        data: { updatedAt: now, lastActivityAt: now },
      });
      await this.lockWaiting(tx, id);

      // AC-9: the rules against the mechanics at commit, not the ones the approver saw
      const onTicket = (
        await tx.ticketAssignment.findMany({
          where: { repairTicketId: ticket.id },
          select: { mechanicId: true },
        })
      ).map((a) => a.mechanicId);
      if (!onTicket.includes(request.mechanicId)) throw transferDecided();

      let replacementId: string | null = null;
      if (dto.replacementMechanicId) {
        const candidate = await tx.mechanic.findUnique({
          where: { id: dto.replacementMechanicId },
          select: candidateSelect,
        });
        const problem = candidateProblem(
          candidate,
          request.mechanicId,
          onTicket,
          ticket.verifiedByUserId,
        );
        if (problem) throw badTransfer(problem);
        replacementId = candidate!.id;
        replacementName = candidate!.name;
      } else if (needsReplacement(request.mechanicId, onTicket)) {
        throw badTransfer('Pick who takes over this ticket.');
      }

      await tx.ticketAssignment.deleteMany({
        where: { repairTicketId: ticket.id, mechanicId: request.mechanicId },
      });
      // Spec 0039, AC-8
      await endClocks(
        tx,
        {
          repairTicketId: ticket.id,
          mechanicId: { in: [request.mechanicId] },
        },
        'UNASSIGNED',
        now,
      );
      if (replacementId) {
        await tx.ticketAssignment.create({
          data: {
            repairTicketId: ticket.id,
            mechanicId: replacementId,
            assignedAt: now,
            assignedByUserId: user.sub,
            assignedByName: whoName(user),
          },
        });
      }
      await tx.transferRequest.update({
        where: { id },
        data: {
          status: 'APPROVED',
          replacementMechanicId: replacementId,
          decidedByUserId: user.sub,
          decidedByName: whoName(user),
          decidedAt: now,
        },
      });
      await tx.auditLog.create({
        data: {
          repairTicketId: ticket.id,
          ...auditData(
            user,
            transferApprovedEvent(request.requestedByName, replacementName),
            now,
          ),
        },
      });
      // AC-11: the requester hears the answer, the replacement the usual assignment item
      await this.notifications.notify(tx, personActor(user), [
        {
          type: 'transfer.approved',
          ticketId: ticket.id,
          mechanicIds: [request.mechanicId],
          data: { replacement: replacementName },
        },
        ...(replacementId
          ? [
              {
                type: 'ticket.assigned' as const,
                ticketId: ticket.id,
                mechanicIds: [replacementId],
              },
            ]
          : []),
      ]);
    });
    this.logger.log(
      `Transfer on ${ticket.repairNumber} approved by ${user.email}: ${request.requestedByName} -> ${replacementName ?? 'nobody new'}`,
    );
    return this.presented(ticket.id, ability);
  }

  // ── Reject (AC-6) ───────────────────────────────────────────────────────────

  async reject(
    id: string,
    dto: RejectTransferDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const request = await this.waiting(id);
    const ticket = await this.readableTicket(request.repairTicketId, ability);
    if (!ability.can('decide', transferSubject(request))) throw ownTransfer();
    // Spec 0046, Coverage: deciding is assigning, so it needs assign on this ticket's garage
    if (!ability.can('assign', subject('RepairTicket', ticket))) {
      throw new ForbiddenException(DENIED);
    }

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await this.lockTicket(tx, ticket.id, now);
      await this.lockWaiting(tx, id);
      await tx.transferRequest.update({
        where: { id },
        data: {
          status: 'REJECTED',
          decisionReason: dto.reason,
          decidedByUserId: user.sub,
          decidedByName: whoName(user),
          decidedAt: now,
        },
      });
      await tx.auditLog.create({
        data: {
          repairTicketId: ticket.id,
          ...auditData(
            user,
            transferRejectedEvent(request.requestedByName, dto.reason),
            now,
          ),
        },
      });
      await this.notifications.notify(tx, personActor(user), [
        {
          type: 'transfer.rejected',
          ticketId: ticket.id,
          mechanicIds: [request.mechanicId],
          data: { reason: dto.reason },
        },
      ]);
    });
    this.logger.log(
      `Transfer on ${ticket.repairNumber} rejected by ${user.email}`,
    );
    return this.presented(ticket.id, ability);
  }

  // ── Withdraw (AC-7) ─────────────────────────────────────────────────────────

  async withdraw(id: string, user: Actor, ability: AppAbility) {
    const request = await this.waiting(id);
    if (!ability.can('withdraw', transferSubject(request))) {
      throw new ForbiddenException(
        'Only the person who asked can withdraw this request.',
      );
    }
    const ticket = await this.readableTicket(request.repairTicketId, ability);

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await this.lockTicket(tx, ticket.id, now);
      await this.lockWaiting(tx, id);
      await tx.transferRequest.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancelCause: 'WITHDRAWN',
          decidedByUserId: user.sub,
          decidedByName: whoName(user),
          decidedAt: now,
        },
      });
      await tx.auditLog.create({
        data: {
          repairTicketId: ticket.id,
          ...auditData(
            user,
            transferCancelledEvent(request.requestedByName, 'WITHDRAWN'),
            now,
          ),
        },
      });
      // AC-11: a withdraw tells nobody; notify still runs once, as in every ticket change
      await this.notifications.notify(tx, personActor(user));
    });
    this.logger.log(
      `Transfer on ${ticket.repairNumber} withdrawn by ${user.email}`,
    );
    return this.presented(ticket.id, ability);
  }

  // ── The dashboard list (AC-13) ──────────────────────────────────────────────

  async listWaiting(
    ability: AppAbility,
    garageId?: string,
  ): Promise<TransferQueueResponse> {
    // Spec 0046, Coverage: the requests the caller may decide, so by `assign` rather than `read`
    // (a ticket they are borrowed for is readable but not theirs to decide); AC-12: the picker
    if (
      !ability.can('read', 'RepairTicket') ||
      !ability.can('assign', 'RepairTicket')
    ) {
      return { items: [], waitingCount: 0 };
    }
    const where: Prisma.TransferRequestWhereInput = {
      status: 'PENDING',
      repairTicket: {
        AND: [
          // Both: someone without ticket.view_all keeps an unconditional assign (spec 0046)
          accessibleBy(ability, 'read').ofType('RepairTicket'),
          accessibleBy(ability, 'assign').ofType('RepairTicket'),
          pickedTicketWhere(ability, garageId),
        ],
      },
    };
    const [rows, waitingCount] = await Promise.all([
      this.prisma.transferRequest.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: LIST_LIMIT,
        select: {
          id: true,
          repairTicketId: true,
          requestedByName: true,
          note: true,
          createdAt: true,
          reason: { select: { name: true } },
          repairTicket: {
            select: {
              repairNumber: true,
              repairStatus: true,
              vehicle: { select: { plateNumber: true } },
            },
          },
        },
      }),
      this.prisma.transferRequest.count({ where }),
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id,
        repairTicketId: r.repairTicketId,
        repairNumber: r.repairTicket.repairNumber,
        vehiclePlate: r.repairTicket.vehicle.plateNumber,
        ticketStatus: r.repairTicket.repairStatus,
        requesterName: r.requestedByName,
        reason: r.reason.name,
        note: r.note,
        createdAt: r.createdAt.toISOString(),
      })),
      waitingCount,
    };
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  /** The checks outside the transaction: 404, then 409 when no longer waiting. */
  private async waiting(id: string) {
    const request = await this.prisma.transferRequest.findUnique({
      where: { id },
      select: {
        status: true,
        repairTicketId: true,
        mechanicId: true,
        requestedByUserId: true,
        requestedByName: true,
      },
    });
    if (!request) throw transferNotFound();
    if (request.status !== 'PENDING') throw transferDecided();
    return request;
  }

  /** AC-9: the same check under the request's row lock, so two deciders can't both win. */
  private async lockWaiting(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM transfer_requests WHERE id = ${id}::uuid FOR UPDATE
    `;
    if (rows[0]?.status !== 'PENDING') throw transferDecided();
  }

  /** The ticket row lock with no updatedAt change (reject and withdraw edit nothing on it). */
  private async lockTicket(tx: Tx, ticketId: string, now: Date) {
    await tx.$executeRaw`
      UPDATE repair_tickets SET last_activity_at = ${now}
      WHERE id = ${ticketId}::uuid
    `;
  }

  private async readableTicket(id: string, ability: AppAbility) {
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id },
      include: ticketInclude,
    });
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    if (!ability.can('read', subject('RepairTicket', ticket))) {
      throw new ForbiddenException(
        'You are not assigned to this repair ticket',
      );
    }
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
