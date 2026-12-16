import { subject } from '@casl/ability';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, RepairStatus, type TicketHold } from '@prisma/client';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { DENIED } from '../../../auth/permissions/permissions.guard';
import { SettingsService } from '../../../settings/settings.service';
import { PrismaService } from '../../../shared/prisma.service';
import { setDueAt } from '../../integrations/bms/set-due-at';
import {
  NotificationsService,
  personActor,
  type NotifyEvent,
} from '../../notifications/notifications.service';
import { applyStatusMove } from '../apply-status-move';
import { resolvePartLinks } from '../parts/part-link';
import {
  auditData,
  holdConfirmedEvent,
  holdDateChangedEvent,
  holdEndedEvent,
  holdRejectedEvent,
  holdStartedEvent,
  stampedAt,
  whoName,
  type Actor,
} from '../audit-events';
import { HOLD_REASON_LIST } from '../lookups/lookup-lists';
import {
  RepairsService,
  ticketInclude,
  type TicketRow,
} from '../repairs.service';
import { STALE_TICKET } from '../ticket-knowledge';
import { assertFresh } from '../ticket-edits';
import { assertTicketReadable } from '../ticket-access';
import { findMove, invalidMoveMessage } from '../ticket-transitions';
import { isFinished } from '../ticket-statuses';
import type { MoveClock } from '../time-log/move-clocks';
import type {
  ChangeHoldDateDto,
  ConfirmHoldDto,
  RejectHoldDto,
  ResumeHoldDto,
  StartHoldDto,
} from '../dto/holds.dto';
import {
  clampHoldTime,
  cleanText,
  decisionReason,
  dueAfterLateReject,
  expectedAtProblem,
  heldDueAt,
  holdInvalid,
  holdProblems,
  holdStartBmsReason,
  REJECT_BMS_REASON,
  restoredDueAt,
  restoredSource,
  RESUME_BMS_REASON,
  workLeftMinutes,
} from './hold-rules';

// Spec 0049: the hold routes. Each runs in one transaction whose first write is the guarded
// ticket update on updatedAt (AC-13a); hold rows change only through conditional updateMany.

export const HOLD_OPEN = {
  statusCode: 409,
  code: 'HOLD_OPEN',
  message: 'This ticket is already on hold.',
} as const;
export const HOLD_DECIDED = {
  statusCode: 409,
  code: 'HOLD_DECIDED',
  message: 'Someone already decided this hold.',
} as const;
export const NO_OPEN_HOLD = {
  statusCode: 409,
  code: 'NO_OPEN_HOLD',
  message: 'This ticket is not on hold.',
} as const;
export const NO_MECHANIC = {
  statusCode: 409,
  code: 'NO_MECHANIC',
  message: 'Assign a mechanic first',
} as const;
export const HOLD_NOT_FOUND = {
  statusCode: 404,
  code: 'HOLD_NOT_FOUND',
  message: 'Hold not found',
} as const;
export const OWN_HOLD = {
  statusCode: 403,
  code: 'OWN_HOLD',
  message: 'Someone else must confirm or reject a hold you placed.',
} as const;

type Ticket = TicketRow;

@Injectable()
export class HoldsService {
  private readonly logger = new Logger(HoldsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repairs: RepairsService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
  ) {}

  // ── Put on hold (AC-5 to AC-7) ──────────────────────────────────────────────

  async start(id: string, dto: StartHoldDto, user: Actor, ability: AppAbility) {
    const ticket = await this.readable(id, ability);
    const approver = this.assertMayHold(ticket, user, ability);
    assertFresh(ticket, dto.lastUpdatedAt);
    if (ticket.repairStatus !== RepairStatus.IN_PROGRESS) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'INVALID_TRANSITION',
        message: invalidMoveMessage(ticket.repairStatus, RepairStatus.ON_HOLD),
      });
    }
    if (await this.openHold(id)) throw new ConflictException(HOLD_OPEN);

    const reason = await this.prisma.lookupValue.findFirst({
      where: { id: dto.reasonId, list: HOLD_REASON_LIST, isActive: true },
      select: { id: true, name: true, code: true },
    });
    if (!reason)
      throw holdInvalid({ reasonId: 'Pick a reason from the list.' });

    const now = new Date();
    const startedAt = clampHoldTime(
      dto.clockAt ? new Date(dto.clockAt) : undefined,
      ticket.statusChangedAt,
      now,
    );
    const note = cleanText(dto.note);
    // Spec 0051, AC-11: each part's Parts list link (a picked value may fill an empty name)
    const links = await resolvePartLinks(
      this.prisma,
      (dto.parts ?? []).map((p) => ({ partId: p.partId, text: p.name })),
    );
    const parts = (dto.parts ?? []).map((p, i) => ({
      name: links[i].text.trim(),
      quantity: p.quantity,
      supplier: cleanText(p.supplier),
      partId: links[i].partId,
    }));
    const expectedAt = new Date(dto.expectedAt);
    const problems = holdProblems({
      code: reason.code,
      note,
      expectedAt,
      startedAt,
      parts,
    });
    if (problems) throw holdInvalid(problems);

    const decision = approver ? 'CONFIRMED' : 'PENDING';
    const work = workLeftMinutes(ticket.dueAt, startedAt);
    const dueAt = heldDueAt({
      expectedAt,
      workLeftMinutes: work,
      dueAtBefore: ticket.dueAt,
    });
    // HOLD_STARTED, the due date row, then the move's STATUS_CHANGE, 1 ms apart
    const moveAt = stampedAt(now, 2);
    const move = findMove(RepairStatus.IN_PROGRESS, RepairStatus.ON_HOLD)!;

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        await this.take(tx, ticket, now, moveAt);
        const hold = await tx.ticketHold.create({
          data: {
            repairTicketId: id,
            reasonId: reason.id,
            reasonName: reason.name,
            note,
            expectedAt,
            decision,
            requestedByUserId: user.sub,
            requestedByName: whoName(user),
            ...(approver && {
              decidedByUserId: user.sub,
              decidedByName: whoName(user),
              decidedAt: now,
            }),
            startedAt,
            dueAtBefore: ticket.dueAt,
            dueSourceBefore: ticket.dueAt ? ticket.dueAtSource : null,
            workLeftMinutes: work,
            parts: { create: parts },
          },
          select: { id: true },
        });
        await tx.auditLog.create({
          data: {
            repairTicketId: id,
            ...auditData(
              user,
              holdStartedEvent({
                reasonName: reason.name,
                expectedAt,
                parts,
                decision,
                note,
              }),
              stampedAt(now, 0),
            ),
          },
        });
        // AC-11: the due clock pauses; the move's BMS update below carries the new date
        if (dueAt) {
          await setDueAt(
            tx,
            ticket,
            {
              dueAt,
              source: 'HOLD',
              reason: `Paused for the hold: ${reason.name}`,
            },
            user,
            stampedAt(now, 1),
            { skipBmsUpdate: true, skipDueNotice: true },
          );
        }
        await applyStatusMove(
          tx,
          await this.locked(tx, ticket),
          move,
          user,
          null,
          now,
          {
            auditAt: moveAt,
            activityAt: moveAt,
            bmsReason: holdStartBmsReason(reason.name),
            // Spec 0039, AC-7: every running clock ends; the caller's at the queued time
            clock: this.clock(ticket, dto.clockAt ? startedAt : undefined),
          },
        );
        const events: NotifyEvent[] =
          decision === 'PENDING'
            ? [
                {
                  type: 'hold.requested',
                  ticketId: id,
                  data: {
                    holdReason: reason.name,
                    expectedAt: expectedAt.toISOString(),
                  },
                },
              ]
            : [];
        await this.notifications.notify(tx, personActor(user), events);
        return { holdId: hold.id };
      });
      this.logger.log(
        `Ticket ${ticket.repairNumber} put on hold (${reason.code ?? reason.name}) by ${user.email}, hold ${result.holdId}`,
      );
    } catch (error) {
      // AC-3: the partial unique index is the backstop for a race the row lock already orders
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(HOLD_OPEN);
      }
      throw error;
    }
    return this.presented(id, ability);
  }

  // ── Confirm and reject (AC-9) ───────────────────────────────────────────────

  async confirm(
    id: string,
    holdId: string,
    dto: ConfirmHoldDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const { ticket, hold } = await this.decidable(id, holdId, ability);
    assertFresh(ticket, dto.lastUpdatedAt);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await this.take(tx, ticket, now, now);
      await this.decide(tx, hold.id, {
        decision: 'CONFIRMED',
        decidedByUserId: user.sub,
        decidedByName: whoName(user),
        decidedAt: now,
      });
      await tx.auditLog.create({
        data: {
          repairTicketId: id,
          ...auditData(user, holdConfirmedEvent(hold.requestedByName), now),
        },
      });
      const requester = requesterMechanic(ticket, hold);
      await this.notifications.notify(
        tx,
        personActor(user),
        requester
          ? [{ type: 'hold.confirmed', ticketId: id, mechanicIds: [requester] }]
          : [],
      );
    });
    return this.presented(id, ability);
  }

  async reject(
    id: string,
    holdId: string,
    dto: RejectHoldDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const { ticket, hold } = await this.decidable(id, holdId, ability);
    assertFresh(ticket, dto.lastUpdatedAt);
    const reason = decisionReason(dto.reason);
    const open = hold.endedAt === null;
    const now = new Date();
    const moveAt = stampedAt(now, 2);
    await this.prisma.$transaction(async (tx) => {
      await this.take(tx, ticket, now, open ? moveAt : stampedAt(now, 1));
      await this.decide(tx, hold.id, {
        decision: 'REJECTED',
        decidedByUserId: user.sub,
        decidedByName: whoName(user),
        decidedAt: now,
        decisionReason: reason,
        ...(open && {
          endedAt: now,
          endCause: 'REJECTED',
          endedByUserId: user.sub,
          endedByName: whoName(user),
        }),
      });
      await tx.auditLog.create({
        data: {
          repairTicketId: id,
          ...auditData(
            user,
            holdRejectedEvent(hold.requestedByName, reason, open),
            stampedAt(now, 0),
          ),
        },
      });
      if (open) {
        // A rejected hold gives no extra time: the date and source from before the hold
        if (hold.dueAtBefore) {
          await setDueAt(
            tx,
            await this.dueOf(tx, id),
            {
              dueAt: hold.dueAtBefore,
              source: restoredSource(hold),
              reason: REJECT_BMS_REASON,
            },
            user,
            stampedAt(now, 1),
            { skipBmsUpdate: true, skipDueNotice: true },
          );
        }
        // M8 with no clock: a rejection starts nobody's clock
        await applyStatusMove(
          tx,
          await this.locked(tx, ticket),
          findMove(RepairStatus.ON_HOLD, RepairStatus.IN_PROGRESS)!,
          user,
          reason,
          now,
          { auditAt: moveAt, activityAt: moveAt, bmsReason: REJECT_BMS_REASON },
        );
      } else {
        // Ended before anyone decided: take back the time the hold added, if the date AC-11
        // restored is still the ticket's (one BMS update, "Hold rejected")
        const due = await this.dueOf(tx, id);
        const back = dueAfterLateReject(hold, {
          dueAt: due.dueAt,
          open: !isFinished(ticket.repairStatus),
        });
        if (back) {
          await setDueAt(
            tx,
            due,
            {
              dueAt: back,
              source: due.dueAtSource ?? restoredSource(hold),
              reason: REJECT_BMS_REASON,
            },
            user,
            stampedAt(now, 1),
            { skipDueNotice: true },
          );
        }
      }
      const requester = requesterMechanic(ticket, hold);
      const mechanicIds = requester
        ? [requester]
        : ticket.assignments.map((a) => a.mechanicId);
      await this.notifications.notify(
        tx,
        personActor(user),
        mechanicIds.length > 0
          ? [
              {
                type: 'hold.rejected',
                ticketId: id,
                mechanicIds,
                data: { reason },
              },
            ]
          : [],
      );
    });
    return this.presented(id, ability);
  }

  // ── Resume (AC-10, AC-11) ───────────────────────────────────────────────────

  async resume(
    id: string,
    dto: ResumeHoldDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const ticket = await this.readable(id, ability);
    this.assertMayHold(ticket, user, ability);
    assertFresh(ticket, dto.lastUpdatedAt);
    const hold = await this.openHold(id);
    if (!hold || ticket.repairStatus !== RepairStatus.ON_HOLD) {
      throw new ConflictException(NO_OPEN_HOLD);
    }
    if (ticket.assignments.length === 0)
      throw new ConflictException(NO_MECHANIC);

    const now = new Date();
    const clockAt = dto.clockAt ? new Date(dto.clockAt) : undefined;
    const endedAt = clampHoldTime(clockAt, hold.startedAt, now);
    const restored = restoredDueAt(hold, endedAt);
    const moveAt = stampedAt(now, 2);
    const { clockSwitched } = await this.prisma.$transaction(async (tx) => {
      await this.take(tx, ticket, now, moveAt);
      const { count } = await tx.ticketHold.updateMany({
        where: { id: hold.id, endedAt: null },
        data: {
          endedAt,
          endCause: 'RESUMED',
          endedByUserId: user.sub,
          endedByName: whoName(user),
          dueAtRestored: restored,
        },
      });
      if (count === 0) throw new ConflictException(STALE_TICKET);
      await tx.auditLog.create({
        data: {
          repairTicketId: id,
          ...auditData(user, holdEndedEvent('RESUMED'), stampedAt(now, 0)),
        },
      });
      if (restored) {
        await setDueAt(
          tx,
          await this.dueOf(tx, id),
          {
            dueAt: restored,
            source: restoredSource(hold),
            reason: RESUME_BMS_REASON,
          },
          user,
          stampedAt(now, 1),
          { skipBmsUpdate: true, skipDueNotice: true },
        );
      }
      // Spec 0039, AC-6: an assigned caller's clock starts with the move, as the status Resume
      const clocks = await applyStatusMove(
        tx,
        await this.locked(tx, ticket),
        findMove(RepairStatus.ON_HOLD, RepairStatus.IN_PROGRESS)!,
        user,
        null,
        now,
        {
          auditAt: moveAt,
          activityAt: moveAt,
          bmsReason: RESUME_BMS_REASON,
          clock: {
            ...this.clock(ticket, clockAt),
            entryId: dto.clockEntryId,
            source: dto.clockSource ?? (dto.clockEntryId ? 'PHONE' : 'SYSTEM'),
          },
        },
      );
      await this.notifications.notify(tx, personActor(user));
      const other = clocks?.switched
        ? await tx.repairTicket.findUnique({
            where: { id: clocks.switched.ticketId },
            select: { vehicle: { select: { plateNumber: true } } },
          })
        : null;
      return {
        clockSwitched: clocks?.switched
          ? { ...clocks.switched, plate: other?.vehicle.plateNumber ?? null }
          : null,
      };
    });
    return { ...(await this.presented(id, ability)), clockSwitched };
  }

  // ── Change the expected date (AC-13) ────────────────────────────────────────

  async changeDate(
    id: string,
    dto: ChangeHoldDateDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const ticket = await this.readable(id, ability);
    this.assertMayHold(ticket, user, ability);
    assertFresh(ticket, dto.lastUpdatedAt);
    const hold = await this.openHold(id);
    if (!hold || ticket.repairStatus !== RepairStatus.ON_HOLD) {
      throw new ConflictException(NO_OPEN_HOLD);
    }
    const reason = decisionReason(dto.reason);
    const now = new Date();
    // AC-13: a queued change is validated like AC-5, against the hold's start
    const at = clampHoldTime(
      dto.clockAt ? new Date(dto.clockAt) : undefined,
      hold.startedAt,
      now,
    );
    const expectedAt = new Date(dto.expectedAt);
    const after = expectedAtProblem(expectedAt, at);
    const within = expectedAtProblem(expectedAt, hold.startedAt);
    if (after || within) throw holdInvalid({ expectedAt: (after ?? within)! });
    if (expectedAt.getTime() === hold.expectedAt.getTime()) {
      return this.presented(id, ability);
    }
    const dueAt = heldDueAt({ ...hold, expectedAt });
    await this.prisma.$transaction(async (tx) => {
      await this.take(tx, ticket, now, dueAt ? stampedAt(now, 1) : now);
      const { count } = await tx.ticketHold.updateMany({
        where: { id: hold.id, endedAt: null },
        data: { expectedAt, partsLateNotifiedAt: null },
      });
      if (count === 0) throw new ConflictException(STALE_TICKET);
      await tx.auditLog.create({
        data: {
          repairTicketId: id,
          ...auditData(
            user,
            holdDateChangedEvent(hold.expectedAt, expectedAt, reason),
            now,
          ),
        },
      });
      if (dueAt) {
        // Its usual one BMS update, with the due date text
        await setDueAt(
          tx,
          await this.dueOf(tx, id),
          { dueAt, source: 'HOLD', reason: 'Hold date changed' },
          user,
          stampedAt(now, 1),
          { skipDueNotice: true },
        );
      }
      await this.notifications.notify(tx, personActor(user));
    });
    return this.presented(id, ability);
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────

  private async readable(id: string, ability: AppAbility): Promise<Ticket> {
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id },
      include: ticketInclude,
    });
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    assertTicketReadable(
      ability,
      ticket,
      'You are not assigned to this repair ticket',
    );
    return ticket;
  }

  /**
   * AC-5 and AC-10: an assigned caller with ticket.work, or a holder of ticket.hold.approve who
   * may act on this ticket's garage. Answers whether the caller is an approver.
   */
  private assertMayHold(
    ticket: Ticket,
    user: Actor,
    ability: AppAbility,
  ): boolean {
    const target = subject('RepairTicket', ticket);
    const approver = ability.can('approveHold', target);
    const assigned = ticket.assignments.some(
      (a) => a.mechanic.authUserId === user.sub,
    );
    if (approver || (assigned && ability.can('work', target))) return approver;
    throw new ForbiddenException(DENIED);
  }

  private openHold(ticketId: string) {
    return this.prisma.ticketHold.findFirst({
      where: { repairTicketId: ticketId, endedAt: null },
    });
  }

  /** AC-9: an approver on the ticket's garage, a hold of this ticket, someone else's, undecided. */
  private async decidable(id: string, holdId: string, ability: AppAbility) {
    const ticket = await this.readable(id, ability);
    if (!ability.can('approveHold', subject('RepairTicket', ticket))) {
      throw new ForbiddenException(DENIED);
    }
    const hold = await this.prisma.ticketHold.findFirst({
      where: { id: holdId, repairTicketId: id },
    });
    if (!hold) throw new NotFoundException(HOLD_NOT_FOUND);
    if (!ability.can('decide', subject('TicketHold', hold))) {
      throw new ForbiddenException(OWN_HOLD);
    }
    if (hold.decision !== 'PENDING') throw new ConflictException(HOLD_DECIDED);
    return { ticket, hold };
  }

  /** AC-13a: the first write, the guarded update on the loaded updatedAt. */
  private async take(
    tx: Prisma.TransactionClient,
    ticket: { id: string; updatedAt: Date },
    now: Date,
    activityAt: Date,
  ) {
    const { count } = await tx.repairTicket.updateMany({
      where: { id: ticket.id, updatedAt: ticket.updatedAt },
      data: { updatedAt: now, lastActivityAt: activityAt },
    });
    if (count === 0) throw new ConflictException(STALE_TICKET);
  }

  /** AC-13a: a decision lands only on a hold still PENDING. */
  private async decide(
    tx: Prisma.TransactionClient,
    holdId: string,
    data: Prisma.TicketHoldUpdateManyMutationInput,
  ) {
    const { count } = await tx.ticketHold.updateMany({
      where: { id: holdId, decision: 'PENDING' },
      data,
    });
    if (count === 0) throw new ConflictException(HOLD_DECIDED);
  }

  /** The ticket as applyStatusMove needs it, read again under the row lock this action holds. */
  private async locked(tx: Prisma.TransactionClient, ticket: Ticket) {
    const row = await tx.repairTicket.findUniqueOrThrow({
      where: { id: ticket.id },
      select: { updatedAt: true, repairStatus: true },
    });
    return {
      id: ticket.id,
      vehicleId: ticket.vehicleId,
      repairStatus: row.repairStatus,
      updatedAt: row.updatedAt,
    };
  }

  private dueOf(tx: Prisma.TransactionClient, id: string) {
    return tx.repairTicket.findUniqueOrThrow({
      where: { id },
      select: { id: true, dueAt: true, dueAtSource: true },
    });
  }

  private clock(ticket: Ticket, at: Date | undefined): MoveClock {
    return {
      rules: {
        shiftEndMinutes: this.settings.get('timelog.shift_end'),
        overtimeHours: this.settings.get('timelog.overtime_max_hours'),
      },
      statusChangedAt: ticket.statusChangedAt,
      at,
      source: at ? 'PHONE' : 'SYSTEM',
    };
  }

  private async presented(id: string, ability: AppAbility) {
    const updated = await this.prisma.repairTicket.findUniqueOrThrow({
      where: { id },
      include: ticketInclude,
    });
    return this.repairs.present(updated, ability);
  }
}

/** The requester's Mechanic id while they are still on the ticket, else null (AC-19). */
function requesterMechanic(
  ticket: Ticket,
  hold: Pick<TicketHold, 'requestedByUserId'>,
): string | null {
  return (
    ticket.assignments.find(
      (a) => a.mechanic.authUserId === hold.requestedByUserId,
    )?.mechanicId ?? null
  );
}
