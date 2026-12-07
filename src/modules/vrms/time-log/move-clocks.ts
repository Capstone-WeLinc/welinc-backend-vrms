import { Prisma, RepairStatus, TimeSource } from '@prisma/client';
import { publish } from '../../notifications/notify-channel';
import { endEntry, placeClock, Switched } from './clock-writes';
import { CapRules, CLOCK_SKEW_MS } from './time-rules';

// Spec 0039, AC-6 and AC-7: what a status move does to the clocks, inside the move's transaction
// and under the ticket row lock it already took. Nothing here ever fails the move.

/** What the status endpoint knows about the caller's own clock. */
export type MoveClock = {
  rules: CapRules;
  /** The ticket's statusChangedAt as it stood before the move. */
  statusChangedAt: Date;
  /** The phone's tap time and entry id, for a move made on the phone. */
  at?: Date;
  entryId?: string;
  source: TimeSource;
};

export type MoveClockResult = {
  /** Stored on the move's audit row, so the In progress period starts or ends at the tap. */
  effectiveAt: Date | null;
  /** The caller's clock on another ticket that Start work or Resume ended. */
  switched: Switched | null;
};

/** The moves a person makes on their own work: Start work and Resume. */
const OWN_STARTS = ['M3', 'M8'];

/** The tap time, never in the future past the skew and never before `notBefore`. */
function clamp(at: Date, notBefore: Date, now: Date): Date {
  const latest = at.getTime() > now.getTime() + CLOCK_SKEW_MS ? now : at;
  return latest < notBefore ? notBefore : latest;
}

export async function moveClocks(
  tx: Prisma.TransactionClient,
  ticket: { id: string; repairStatus: RepairStatus },
  move: { id: string; to: RepairStatus },
  actorUserId: string | null,
  now: Date,
  clock?: MoveClock,
): Promise<MoveClockResult> {
  const result: MoveClockResult = { effectiveAt: null, switched: null };

  // Any move out of In progress ends every running clock on the ticket
  if (
    ticket.repairStatus === RepairStatus.IN_PROGRESS &&
    move.to !== RepairStatus.IN_PROGRESS
  ) {
    const running = await tx.timeEntry.findMany({
      where: { repairTicketId: ticket.id, endedAt: null, removedAt: null },
      include: { mechanic: { select: { authUserId: true } } },
    });
    if (clock?.at) {
      result.effectiveAt = clamp(clock.at, clock.statusChangedAt, now);
    }
    for (const entry of running) {
      const own = entry.mechanic.authUserId === actorUserId;
      const end =
        own && clock?.at ? clamp(clock.at, entry.startedAt, now) : now;
      if (own && clock?.at) result.effectiveAt = end;
      await endEntry(tx, entry, end, 'STATUS', 'SYSTEM', {
        offline: now.getTime() - end.getTime() > CLOCK_SKEW_MS,
      });
    }
    return result;
  }

  // The caller's own move into In progress starts their clock; nobody else's move does
  if (
    move.to !== RepairStatus.IN_PROGRESS ||
    !OWN_STARTS.includes(move.id) ||
    !clock ||
    !actorUserId
  ) {
    return result;
  }
  const at = clock.at ? clamp(clock.at, clock.statusChangedAt, now) : now;
  if (clock.at) result.effectiveAt = at;

  const mine = await tx.ticketAssignment.findFirst({
    where: {
      repairTicketId: ticket.id,
      mechanic: { authUserId: actorUserId },
    },
    select: { mechanicId: true, assignedAt: true },
  });
  if (!mine) return result;
  // A time.start sent ahead of its move already made this entry
  if (
    clock.entryId &&
    (await tx.timeEntry.findUnique({ where: { id: clock.entryId } }))
  ) {
    return result;
  }
  const start = at < mine.assignedAt ? mine.assignedAt : at;
  const placed = await placeClock(tx, {
    id: clock.entryId,
    ticketId: ticket.id,
    mechanicId: mine.mechanicId,
    start,
    periodEnd: null,
    source: clock.source,
    rules: clock.rules,
    offline: now.getTime() - start.getTime() > CLOCK_SKEW_MS,
    adjusted: clock.at !== undefined && start.getTime() !== clock.at.getTime(),
  });
  if (placed.outcome === 'started' && placed.switched) {
    result.switched = placed.switched;
    await publish(tx, [{ k: 'ticket', t: [placed.switched.ticketId] }]);
  }
  return result;
}
