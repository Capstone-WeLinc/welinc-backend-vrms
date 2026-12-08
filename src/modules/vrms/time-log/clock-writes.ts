import { Prisma, TimeEndReason, TimeEntry, TimeSource } from '@prisma/client';
import { publish } from '../../notifications/notify-channel';
import { CapRules, capAt, earliest, fitStart } from './time-rules';

// Spec 0039: every write that starts or ends a clock, inside the caller's transaction.

/** One person's starts run one at a time, so two devices can't race (Server rules). */
export async function lockPerson(
  tx: Prisma.TransactionClient,
  mechanicId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`time:${mechanicId}`}, 0))`;
}

/**
 * Ends one running entry at `at`, never past its cap. An end at or before the start deletes the
 * entry, since it never held time (AC-12). Null means deleted.
 */
export async function endEntry(
  tx: Prisma.TransactionClient,
  entry: Pick<TimeEntry, 'id' | 'startedAt' | 'capAt'>,
  at: Date,
  reason: TimeEndReason,
  source: TimeSource,
  marks: { offline?: boolean; adjusted?: boolean } = {},
): Promise<TimeEntry | null> {
  const end = earliest(at, entry.capAt)!;
  if (end <= entry.startedAt) {
    await tx.timeEntry.deleteMany({ where: { id: entry.id } });
    return null;
  }
  return tx.timeEntry.update({
    where: { id: entry.id },
    data: {
      endedAt: end,
      endReason: reason,
      endSource: source,
      ...(marks.offline && { offline: true }),
      ...(marks.adjusted && { adjusted: true }),
    },
  });
}

export type NewClock = {
  id?: string;
  ticketId: string;
  mechanicId: string;
  start: Date;
  /** Where the ticket's In progress period closed, for a start that arrives late. */
  periodEnd: Date | null;
  source: TimeSource;
  rules: CapRules;
  offline?: boolean;
  adjusted?: boolean;
  backdated?: boolean;
};

export type Placed =
  | {
      outcome: 'started';
      entry: TimeEntry;
      switched: Switched | null;
      trimmed: Trim[];
      adjusted: boolean;
    }
  | { outcome: 'alreadyRunning'; entryId: string }
  | { outcome: 'nothingLeft' };

export type Switched = { entryId: string; ticketId: string };
export type Trim = { from: Date; to: Date };

/**
 * AC-2, AC-12: starts a clock, ending the person's clock on another ticket at the same moment.
 * Writes nothing when there is nothing to write, so a status move can ignore the outcome.
 */
export async function placeClock(
  tx: Prisma.TransactionClient,
  clock: NewClock,
): Promise<Placed> {
  await lockPerson(tx, clock.mechanicId);
  const held = await tx.timeEntry.findMany({
    where: {
      mechanicId: clock.mechanicId,
      removedAt: null,
      OR: [{ endedAt: null }, { endedAt: { gt: clock.start } }],
    },
    orderBy: { startedAt: 'asc' },
  });
  const fit = fitStart(held, clock.ticketId, clock.start);
  if (fit.alreadyRunning) {
    return { outcome: 'alreadyRunning', entryId: fit.alreadyRunning.id };
  }
  const end = earliest(clock.periodEnd, fit.until);
  if (end && end <= fit.start) return { outcome: 'nothingLeft' };

  if (fit.switched) {
    await endEntry(tx, fit.switched, fit.start, 'SWITCH', clock.source);
  }
  const adjusted = (clock.adjusted ?? false) || fit.trimmed.length > 0;
  const entry = await tx.timeEntry.create({
    data: {
      ...(clock.id && { id: clock.id }),
      repairTicketId: clock.ticketId,
      mechanicId: clock.mechanicId,
      startedAt: fit.start,
      capAt: capAt(fit.start, clock.rules),
      startSource: clock.source,
      offline: clock.offline ?? false,
      adjusted,
      backdated: clock.backdated ?? false,
      ...(end && {
        endedAt: end,
        endSource: 'SYSTEM' as const,
        // Ended by the person's later clock, else by the move that closed the period
        endReason:
          end.getTime() === fit.until?.getTime()
            ? ('SWITCH' as const)
            : ('STATUS' as const),
      }),
    },
  });
  return {
    outcome: 'started',
    entry,
    switched: fit.switched
      ? {
          entryId: fit.switched.id,
          ticketId: fit.switched.repairTicketId,
        }
      : null,
    trimmed: fit.trimmed,
    adjusted,
  };
}

/** AC-8: ends the running clocks matching `where` (an unassignment or a deactivation). */
export async function endClocks(
  tx: Prisma.TransactionClient,
  where: { repairTicketId?: string; mechanicId?: { in: string[] } },
  reason: TimeEndReason,
  now: Date,
): Promise<void> {
  const running = await tx.timeEntry.findMany({
    where: { ...where, endedAt: null, removedAt: null },
  });
  for (const entry of running) {
    await endEntry(tx, entry, now, reason, 'SYSTEM');
  }
  if (running.length > 0) {
    await publish(tx, [
      { k: 'ticket', t: [...new Set(running.map((e) => e.repairTicketId))] },
    ]);
  }
}
