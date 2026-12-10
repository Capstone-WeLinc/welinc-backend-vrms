import { HoldEndCause, Prisma, RepairStatus } from '@prisma/client';
import { setDueAt } from '../../integrations/bms/set-due-at';
import {
  auditData,
  holdEndedEvent,
  stampedAt,
  SYSTEM_ACTOR,
  type RowActor,
} from '../audit-events';
import { isFinished } from '../ticket-statuses';
import { restoredDueAt, restoredSource } from './hold-rules';

// Spec 0049: the writes a hold shares with applyStatusMove. Kept apart from the service so the
// move can call it without a dependency on the hold routes.

/** The open hold of a ticket, as the hold rules need it. */
export const openHoldSelect = {
  id: true,
  startedAt: true,
  expectedAt: true,
  dueAtBefore: true,
  dueSourceBefore: true,
  workLeftMinutes: true,
} satisfies Prisma.TicketHoldSelect;

/** The end cause of a move out of On hold that is not M8 (AC-4). */
export function holdEndCauseFor(move: {
  id: string;
}): Exclude<HoldEndCause, 'RESUMED' | 'REJECTED'> {
  if (move.id === 'M9') return 'OUTSOURCED';
  if (move.id === 'OV') return 'OVERRIDE';
  return 'CANCELLED';
}

/**
 * AC-4 and AC-11: any move out of On hold other than M8 ends the open hold, inside the move's
 * transaction and under the row lock it took, by System (the pattern of closeWaitingTransfer).
 * Only an override to an open status restores the due date (end time plus the work left, the
 * source saved at the start); the BMS update the move queues next carries it. M9's shop date and
 * a finished ticket write no date.
 */
export async function endHoldWithMove(
  tx: Prisma.TransactionClient,
  ticket: { id: string; repairStatus: RepairStatus },
  move: { id: string; to: RepairStatus },
  actor: RowActor,
  now: Date,
  auditAt: Date,
): Promise<void> {
  if (ticket.repairStatus !== RepairStatus.ON_HOLD || move.id === 'M8') return;
  const hold = await tx.ticketHold.findFirst({
    where: { repairTicketId: ticket.id, endedAt: null },
    select: openHoldSelect,
  });
  if (!hold) return;
  const cause = holdEndCauseFor(move);
  const restores = move.id === 'OV' && !isFinished(move.to);
  const restored = restores ? restoredDueAt(hold, now) : null;
  await tx.ticketHold.update({
    where: { id: hold.id },
    data: {
      endedAt: now,
      endCause: cause,
      endedByUserId: null,
      endedByName: null,
      ...(restored && { dueAtRestored: restored }),
    },
  });
  await tx.auditLog.create({
    data: {
      repairTicketId: ticket.id,
      ...auditData(SYSTEM_ACTOR, holdEndedEvent(cause), stampedAt(auditAt, 2)),
    },
  });
  if (!restores || !hold.dueAtBefore) return;
  const current = await tx.repairTicket.findUniqueOrThrow({
    where: { id: ticket.id },
    select: { id: true, dueAt: true, dueAtSource: true },
  });
  await setDueAt(
    tx,
    current,
    { dueAt: restored, source: restoredSource(hold), reason: 'Hold ended' },
    actor,
    stampedAt(auditAt, 3),
    // The move's own BMS update follows with the new date (AC-25: one update per action)
    { skipBmsUpdate: true, skipDueNotice: true },
  );
}
