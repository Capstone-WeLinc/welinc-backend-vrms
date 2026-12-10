import { offersOnCancel, offersOnSettle } from '../knowledge/knowledge-offers';
import { ConflictException } from '@nestjs/common';
import { Prisma, RepairStatus } from '@prisma/client';
import {
  RowActor,
  AuditEventData,
  auditData,
  isSystemActor,
  statusEvent,
  statusOverrideEvent,
  whoName,
  stampedAt,
} from './audit-events';
import {
  livePhotoCounts,
  photoNeedOf,
  photoNeedUnmet,
  photoRequired,
  PhotoSwitches,
} from './photo-rules';
import { STALE_TICKET } from './ticket-knowledge';
import { fillOriginalOnClose, markTidyOnSend } from './fix-note-tidy';
import { closeReviews, markedWork, resetOnResend } from './issue-reviews';
import { isFinished, STATUS_LABELS } from './ticket-statuses';
import { overrideMechanicProblem } from './status-override';
import { closeWaitingTransfer } from './transfers/close-waiting-transfer';
import { endHoldWithMove } from './holds/hold-writes';
import { isTransferable } from './transfers/transfer-rules';
import type { TicketMove } from './ticket-transitions';
import {
  moveClocks,
  type MoveClock,
  type MoveClockResult,
} from './time-log/move-clocks';
import { writeLoggedHours } from './time-log/split-hours';
import {
  queueVmmsRepairEvent,
  type VmmsRepairEventType,
} from '../integrations/vmms-repair-events';
import {
  CHANGE_REASON,
  queueBmsRepairUpdate,
} from '../integrations/bms/bms-repair-updates';
import { declineWaitingExpedites } from '../integrations/bms/expedite-answers';
import {
  checkRepeatRepair,
  type RepeatRule,
} from '../integrations/repeat-repairs';
import { requestRetirement } from '../integrations/retirement-requests';
import { queueNotification } from '../notifications/notify-queue';
import type { NotifyEvent } from '../notifications/notifications.service';

// Spec 0014, AC-1, AC-7, AC-9, AC-10 and AC-12: every effect of one status move, inside the
// caller's transaction. Later features call it with their own trigger's move.

/** Spec 0018: the statuses whose first entry means work has started (M3 and M9). */
const WORK_STARTS: RepairStatus[] = [
  RepairStatus.IN_PROGRESS,
  RepairStatus.OUTSOURCED,
];

/** Spec 0018: one helper decides whether work has started on a ticket. */
export function workStarted(ticket: { workStartedAt: Date | null }): boolean {
  return ticket.workStartedAt !== null;
}

/** What a move needs to know about the ticket, as loaded before the transaction. */
export type MovingTicket = {
  id: string;
  repairStatus: RepairStatus;
  updatedAt: Date;
  vehicleId: string;
};

export type MoveOptions = {
  /** Extra scalar fields the caller writes with the move (remarks, cancel reason, costs). */
  data?: Prisma.RepairTicketUpdateManyMutationInput;
  /** Per issue writes, such as the resolutions of Send for verification (AC-11). */
  issues?: { id: string; data: Prisma.RepairIssueUpdateInput }[];
  /** The audit row to write instead of STATUS_CHANGE (the unassign release keeps its own). */
  audit?: AuditEventData;
  /**
   * Spec 0021, AC-3b: the time of the audit row, for a caller whose action writes more than one
   * row (stamped in write order). Defaults to `now`.
   */
  auditAt?: Date;
  /** The ticket's lastActivityAt: the newest row the action writes. Defaults to `now`. */
  activityAt?: Date;
  /**
   * Spec 0018, AC-7: the photo switches, passed only by the status endpoint. Other callers (the
   * mechanic release) leave it out, so no photo rule ever runs for them.
   */
  photoRules?: PhotoSwitches;
  /**
   * Spec 0033: an Admin override (move `OV`). It writes STATUS_OVERRIDE with the reason, runs no
   * move check, records no verifier, clears what leaving a finished or outside shop status leaves
   * behind, ends any send back, and sends no move notification.
   */
  override?: { reason: string };
  /**
   * Spec 0029 (child 0005), AC-29: the repeat repair settings, checked when the move closes the
   * ticket. Left out, no check runs (callers that never close).
   */
  repeatRule?: RepeatRule;
  /**
   * Spec 0029 (child 0005), AC-28: a close as beyond repair. It sends no COMPLETED; it asks VMMS
   * to retire the truck instead (audit row 1 ms after the move's).
   */
  beyondRepair?: { reason: string; estimatedRepairCost: number | null };
  /**
   * Spec 0042, AC-21: the "tidy fix notes" setting with the AI module, read by the caller. Left out
   * means off: a changed note still clears its old tidy and check, but no tidy is queued.
   */
  tidy?: boolean;
  /**
   * Spec 0039, AC-6 and AC-7: the caller's own clock, passed only by the status endpoint. Left
   * out, a move still ends running clocks but starts none.
   */
  clock?: MoveClock;
  /**
   * Spec 0049, AC-25: the changeReason BMS gets for this move ("On hold, waiting for parts",
   * "Work resumed", "Hold rejected"). Defaults to bmsChangeReason(move.to).
   */
  bmsReason?: string;
};

/** Spec 0033, AC-3: the open statuses whose issues lose their resolvedAt on the way in. */
const REOPENS_WORK: RepairStatus[] = [
  RepairStatus.OPEN,
  RepairStatus.ASSIGNED,
  RepairStatus.IN_PROGRESS,
];

/** Spec 0027: the moves that end a send back (to For verification, Closed or Cancelled). */
export function clearsSentBack(move: Pick<TicketMove, 'to'>): boolean {
  return (
    move.to === RepairStatus.FOR_VERIFICATION ||
    move.to === RepairStatus.CLOSED ||
    move.to === RepairStatus.CANCELLED
  );
}

export async function applyStatusMove(
  tx: Prisma.TransactionClient,
  ticket: MovingTicket,
  move: TicketMove,
  actor: RowActor,
  note: string | null | undefined,
  now: Date,
  options: MoveOptions = {},
): Promise<MoveClockResult> {
  // Never write a move the table does not hold from this status
  if (!move.from.includes(ticket.repairStatus)) {
    throw new Error(
      `Move ${move.id} does not start from ${ticket.repairStatus}`,
    );
  }
  // Spec 0029, AC-36: sending a ticket out (M9) stores VMMS's outside shop with the move. M13
  // (back from Pending approval) keeps the shop the ticket already has.
  if (move.id === 'M9' && !options.data?.vmmsProviderId) {
    throw new Error('A move to Outsourced needs the outside shop');
  }

  const override = options.override;
  if (override && move.id !== 'OV') {
    throw new Error('Only the override move takes the override option');
  }
  const beyondRepair = options.beyondRepair;
  if (beyondRepair && (override || move.to !== RepairStatus.CLOSED)) {
    throw new Error('Only a verified close can be beyond repair');
  }
  const closes = move.to === RepairStatus.CLOSED;
  // 1. The conditional ticket update: only the loaded updatedAt may move on (AC-12)
  const { count } = await tx.repairTicket.updateMany({
    where: { id: ticket.id, updatedAt: ticket.updatedAt },
    data: {
      ...options.data,
      ...(override && overrideFields(ticket.repairStatus, move.to, override)),
      repairStatus: move.to,
      updatedAt: now,
      lastActivityAt: options.activityAt ?? options.auditAt ?? now,
      statusChangedAt: now, // spec 0015, AC-7: written with every status move
      isUnlocked: false,
      ...(isFinished(move.to) && { closedAt: now }),
      // Spec 0027: Return to mechanic (M6) records the send back; the next send for
      // verification, a close or a cancel clears it. Other moves leave it as it is.
      ...(move.id === 'M6' && { sentBackAt: now }),
      ...(clearsSentBack(move) && { sentBackAt: null }),
      ...(beyondRepair && { closeOutcome: 'BEYOND_REPAIR' as const }),
      // Whoever closes the ticket verified it; cancelling records no verifier (AC-7, AC-10).
      // An override close records none either (spec 0033, AC-5)
      ...(closes &&
        !override &&
        !isSystemActor(actor) && {
          verifiedByUserId: actor.sub,
          verifiedByName: whoName(actor),
          verifiedAt: now,
        }),
    },
  });
  if (count === 0) throw new ConflictException(STALE_TICKET);

  // Spec 0038, AC-7: a cancel ends the open shop job as CANCELLED; an override out of an outside
  // shop status ends it as PULLED_BACK with the override's reason. Under the row lock just taken
  if (move.to === RepairStatus.CANCELLED || override) {
    const leavesShop =
      ticket.repairStatus === RepairStatus.OUTSOURCED ||
      ticket.repairStatus === RepairStatus.PENDING_APPROVAL;
    if (move.to === RepairStatus.CANCELLED || leavesShop) {
      await tx.outsourcedJob.updateMany({
        where: {
          repairTicketId: ticket.id,
          state: { in: ['AT_SHOP', 'AWAITING_APPROVAL'] },
        },
        data:
          move.to === RepairStatus.CANCELLED
            ? {
                state: 'CANCELLED',
                endedAt: now,
                endReason: override
                  ? `Status override: ${override.reason}`.slice(0, 500)
                  : 'Ticket cancelled',
              }
            : {
                state: 'PULLED_BACK',
                endedAt: now,
                endReason: `Status override: ${override!.reason}`.slice(0, 500),
              },
      });
    }
  }

  // Spec 0049, AC-4: leaving On hold other than by M8 ends the open hold under the row lock just
  // taken; an override to an open status restores the due date before the BMS update below
  await endHoldWithMove(tx, ticket, move, actor, now, options.auditAt ?? now);

  // Spec 0033, AC-11: Open means no mechanic and Assigned at least one, counted under the row lock
  // the update above took, so an assignment saved at the same moment can't slip past it
  if (override) {
    const problem = overrideMechanicProblem(
      move.to,
      await tx.ticketAssignment.count({ where: { repairTicketId: ticket.id } }),
    );
    if (problem) throw problem;
  }

  // Spec 0018, AC-7: the photo rule, counted after the update above took the ticket row lock.
  // Upload, remove and move take the same lock, so the count is the one at commit; a failure
  // throws and the caller's transaction rolls the move back.
  if (options.photoRules && photoNeedOf(move, options.photoRules)) {
    const unmet = photoNeedUnmet(
      move,
      options.photoRules,
      await livePhotoCounts(tx, ticket.id),
    );
    if (unmet) throw photoRequired(move, unmet);
  }

  // Spec 0018: the first move into a started status (M3, or M9) records when work started. Only
  // a null column is written, under the row lock just taken, so it is set once and never cleared.
  if (WORK_STARTS.includes(move.to)) {
    await tx.repairTicket.updateMany({
      where: { id: ticket.id, workStartedAt: null },
      data: { workStartedAt: now, updatedAt: now },
    });
  }

  // Spec 0035 child 0002: Verify and close refuses a Not fixed issue and marks the unmarked ones
  // Good, under the row lock just taken. The override close skips it, like the other rules
  if (move.id === 'M5' && !isSystemActor(actor)) {
    await closeReviews(
      tx,
      ticket.id,
      { sub: actor.sub, name: whoName(actor) },
      now,
    );
  }

  // Spec 0039, AC-6 and AC-7: the clocks follow the move, under the row lock just taken
  const clocks = await moveClocks(
    tx,
    ticket,
    move,
    isSystemActor(actor) ? null : actor.sub,
    now,
    options.clock,
  );

  // 2. Issue writes: the caller's, then the backward rule (AC-9)
  // Child 0002: Send for verification again clears Not fixed marks, and Good ones whose work changed
  const resent = move.id === 'M4' ? await markedWork(tx, ticket.id) : [];
  for (const issue of options.issues ?? []) {
    await tx.repairIssue.update({ where: { id: issue.id }, data: issue.data });
  }
  await resetOnResend(tx, resent);
  // Spec 0039, AC-24: each issue's share of the logged time, the clocks just ended included
  if (move.to === RepairStatus.FOR_VERIFICATION) {
    await writeLoggedHours(tx, ticket.id, now);
  }
  // Spec 0042, AC-21, AC-23 and AC-24: the note tidy follows the note
  if (move.to === RepairStatus.FOR_VERIFICATION) {
    await markTidyOnSend(tx, ticket.id, options.tidy ?? false);
  }
  if (move.to === RepairStatus.CLOSED) {
    await fillOriginalOnClose(tx, ticket.id, now);
  }
  if (REOPENS_WORK.includes(move.to)) {
    // Ticks, notes, hours and the followed choice stay; only resolvedAt is cleared (spec 0033,
    // AC-3: an override back to Open or Assigned too)
    await tx.repairIssue.updateMany({
      where: { repairTicketId: ticket.id },
      data: { resolvedAt: null },
    });
  }

  // Spec 0044, AC-38: offers settle with the move, whichever path made it (override included)
  if (move.to === RepairStatus.CANCELLED) {
    await offersOnCancel(tx, ticket.id, now);
  } else if (
    move.to === RepairStatus.FOR_VERIFICATION ||
    move.to === RepairStatus.CLOSED
  ) {
    await offersOnSettle(
      tx,
      await tx.repairIssue.findMany({
        where: { repairTicketId: ticket.id },
        select: { id: true, knowledgeEntryId: true },
      }),
      now,
    );
  }

  // 3. The audit row
  const event =
    options.audit ??
    (override
      ? statusOverrideEvent(ticket.repairStatus, move.to, override.reason)
      : statusEvent(ticket.repairStatus, move.to, note));
  await tx.auditLog.create({
    data: {
      repairTicketId: ticket.id,
      ...auditData(
        actor,
        withEffectiveAt(event, clocks.effectiveAt),
        options.auditAt ?? now,
      ),
    },
  });

  // 3b. Spec 0034, AC-8: a waiting transfer request ends when the ticket leaves Assigned and In
  // progress, by System, stamped right after this move's row
  if (!isTransferable(move.to)) {
    await closeWaitingTransfer(
      tx,
      ticket.id,
      'STATUS_CHANGED',
      stampedAt(options.auditAt ?? now, 1),
    );
  }

  // 4. Suite spec 0012: the system only ever sends a ticket back to Open. The truck itself is no
  // longer written here: VMMS owns its status and odometer and hears of the move through the
  // repair event (spec 0029, AC-4 and AC-13).
  if (isFinished(move.to) && isSystemActor(actor)) {
    throw new Error('The system never finishes a ticket');
  }

  // 4b. Spec 0029 (child 0005), AC-29: a close can make the truck's repair a repeat one
  if (closes && options.repeatRule) {
    await checkRepeatRepair(tx, ticket.id, options.repeatRule, now);
  }

  // 5. Spec 0029, AC-13: VMMS hears of the move in the same transaction, with the row locked by
  // the conditional update above, so two moves on one ticket queue in commit order
  // Child 0005, AC-28: beyond repair asks for retirement instead; COMPLETED waits on VMMS
  if (beyondRepair) {
    const auditAt = options.auditAt ?? now;
    await requestRetirement(
      tx,
      ticket.id,
      beyondRepair,
      actor,
      new Date(auditAt.getTime() + 1),
    );
  } else {
    await queueVmmsRepairEvent(tx, ticket.id, vmmsEventFor(move.to));
  }

  // 6. Spec 0029 (child 0003), AC-17 and AC-19: BMS hears of the move the same way. A finished
  // ticket then declines its waiting expedite requests, their answers queued after the update
  await queueBmsRepairUpdate(
    tx,
    ticket.id,
    options.bmsReason ?? bmsChangeReason(move.to),
  );
  if (move.to === RepairStatus.CLOSED || move.to === RepairStatus.CANCELLED) {
    await declineWaitingExpedites(
      tx,
      ticket.id,
      move.to,
      options.auditAt ?? now,
    );
  }

  // 7. Spec 0031: the move's notification, sent by the action's notify() at the end of its
  // transaction (the assignment moves M1 and M2 notify through their own edit)
  // An override sends its own notices instead (spec 0033, AC-7)
  const events = override
    ? overrideNotifications(ticket.repairStatus, move.to, ticket.id, override)
    : [moveNotification(move, ticket.id, note)].filter((e) => e !== null);
  for (const event of events) queueNotification(tx, event);
  return clocks;
}

/** Spec 0039, AC-6 and AC-7: the tap time a move counts from, on its status change. */
function withEffectiveAt(event: AuditEventData, at: Date | null) {
  if (!at) return event;
  return {
    ...event,
    changes: event.changes.map((change) =>
      change.field === 'repairStatus'
        ? { ...change, effectiveAt: at.toISOString() }
        : change,
    ),
  };
}

/**
 * Spec 0033, AC-7: the mechanics always hear of an override; the verifiers only when it moves
 * into or out of For verification, or closes. notify() keeps one item per person.
 */
export function overrideNotifications(
  from: RepairStatus,
  to: RepairStatus,
  ticketId: string,
  override: { reason: string },
): NotifyEvent[] {
  const data = {
    from: STATUS_LABELS[from],
    to: STATUS_LABELS[to],
    reason: override.reason.trim(),
  };
  const touchesVerification =
    from === RepairStatus.FOR_VERIFICATION ||
    to === RepairStatus.FOR_VERIFICATION ||
    to === RepairStatus.CLOSED;
  return [
    { type: 'ticket.status_overridden', ticketId, data },
    ...(touchesVerification
      ? [{ type: 'ticket.override_verification' as const, ticketId, data }]
      : []),
  ];
}

/**
 * Spec 0033, AC-3, AC-5 and AC-8: the fields an override clears or writes besides the status.
 * Spread before closedAt, so a move into Closed or Cancelled still writes a fresh closedAt.
 */
export function overrideFields(
  from: RepairStatus,
  to: RepairStatus,
  override: { reason: string },
): Prisma.RepairTicketUpdateManyMutationInput {
  return {
    // Never a send back, and it ends one in force (AC-8)
    sentBackAt: null,
    ...(from === RepairStatus.CLOSED && {
      closedAt: null,
      verifiedByUserId: null,
      verifiedByName: null,
      verifiedAt: null,
      // Spec 0029 (child 0005): the next close asks again
      closingOdometer: null,
      closeOutcome: 'REPAIRED',
    }),
    ...(from === RepairStatus.CANCELLED && {
      closedAt: null,
      cancellationReason: null,
    }),
    ...((from === RepairStatus.OUTSOURCED ||
      from === RepairStatus.PENDING_APPROVAL) && {
      vmmsProviderId: null,
      outsideShopName: null,
    }),
    ...(to === RepairStatus.CANCELLED && {
      cancellationReason: override.reason.trim(),
    }),
  };
}

/** Spec 0031, Event catalog: what a status move tells people, if anything. */
export function moveNotification(
  move: Pick<TicketMove, 'id' | 'to'>,
  ticketId: string,
  note: string | null | undefined,
): NotifyEvent | null {
  if (move.id === 'M6') {
    return {
      type: 'ticket.sent_back',
      ticketId,
      data: { remarks: note ?? null },
    };
  }
  if (move.to === RepairStatus.FOR_VERIFICATION) {
    return { type: 'ticket.verify_requested', ticketId };
  }
  if (move.to === RepairStatus.CLOSED) {
    return { type: 'ticket.verified', ticketId };
  }
  if (move.to === RepairStatus.CANCELLED) {
    return {
      type: 'ticket.cancelled',
      ticketId,
      data: { reason: note ?? null },
    };
  }
  return null;
}

/** The change reason a move sends BMS. */
export function bmsChangeReason(to: RepairStatus): string {
  if (to === RepairStatus.CLOSED) return CHANGE_REASON.finished;
  if (to === RepairStatus.CANCELLED) return CHANGE_REASON.cancelled;
  return CHANGE_REASON.status(STATUS_LABELS[to]);
}

/** The repair event a move sends VMMS: the end of the repair, or a status change. */
export function vmmsEventFor(to: RepairStatus): VmmsRepairEventType {
  if (to === RepairStatus.CLOSED) return 'COMPLETED';
  if (to === RepairStatus.CANCELLED) return 'CANCELLED';
  return 'STATUS_UPDATED';
}
