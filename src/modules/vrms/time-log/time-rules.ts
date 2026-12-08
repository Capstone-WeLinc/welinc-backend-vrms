// Spec 0039: the pure rules of the time log (caps, In progress periods and the gap fit).

export const CLOCK_SKEW_MS = 2 * 60_000;
const DAY_MS = 86_400_000;
const MANILA_MS = 8 * 3_600_000;

/** The start of the Philippine calendar day `at` falls on, as a UTC instant. */
export function manilaDayStart(at: Date): Date {
  const local = at.getTime() + MANILA_MS;
  return new Date(local - (local % DAY_MS) - MANILA_MS);
}

export type CapRules = { shiftEndMinutes: number; overtimeHours: number };

/** AC-17: worked out once, at start: that day's shift end, or the overtime limit after it. */
export function capAt(startedAt: Date, rules: CapRules): Date {
  const shiftEnd = new Date(
    manilaDayStart(startedAt).getTime() + rules.shiftEndMinutes * 60_000,
  );
  return startedAt < shiftEnd
    ? shiftEnd
    : new Date(startedAt.getTime() + rules.overtimeHours * 3_600_000);
}

export type Period = { from: Date; to: Date | null };

export type PeriodTicket = {
  repairStatus: string;
  workStartedAt: Date | null;
  closedAt: Date | null;
  statusChangedAt: Date;
};

type StatusChange = {
  field: string;
  before?: unknown;
  after?: unknown;
  effectiveAt?: unknown;
};

/**
 * AC-11: when the ticket was In progress, from every audit row that records a status change. A
 * change counts at its `effectiveAt` (the phone's tap) when it has one.
 */
export function progressPeriods(
  rows: { changes: unknown; createdAt: Date }[],
  ticket: PeriodTicket,
): Period[] {
  const moves = rows
    .flatMap((row) =>
      (Array.isArray(row.changes) ? (row.changes as StatusChange[]) : [])
        .filter((c) => c.field === 'repairStatus')
        .map((c) => ({
          before: c.before,
          after: c.after,
          at:
            typeof c.effectiveAt === 'string'
              ? new Date(c.effectiveAt)
              : row.createdAt,
        })),
    )
    .sort((a, b) => a.at.getTime() - b.at.getTime());

  const running = ticket.repairStatus === 'IN_PROGRESS';
  if (moves.length === 0) {
    if (!ticket.workStartedAt) {
      return running ? [{ from: ticket.statusChangedAt, to: null }] : [];
    }
    return [
      {
        from: ticket.workStartedAt,
        to: running ? null : (ticket.closedAt ?? ticket.statusChangedAt),
      },
    ];
  }

  const periods: Period[] = [];
  let open: Date | null = null;
  for (const move of moves) {
    if (move.after === 'IN_PROGRESS') {
      open ??= move.at;
    } else if (move.before === 'IN_PROGRESS') {
      const from = open ?? ticket.workStartedAt ?? move.at;
      periods.push({ from, to: move.at });
      open = null;
    }
  }
  // The ticket's own status is the truth about the current period
  if (running) {
    periods.push({ from: open ?? ticket.statusChangedAt, to: null });
  }
  return periods;
}

/**
 * AC-11: the first period a clock starting at `at` can fall in, its start moved up to the period
 * when it is earlier. Null when the ticket was not In progress from `at` on.
 */
export function fitToPeriod(periods: Period[], at: Date): Period | null {
  const period = periods.find((p) => p.to === null || p.to > at);
  if (!period) return null;
  return { from: at < period.from ? period.from : at, to: period.to };
}

export type Held = {
  id: string;
  repairTicketId: string;
  startedAt: Date;
  endedAt: Date | null;
  capAt: Date;
};

export type StartFit<T extends Held> =
  | { alreadyRunning: T }
  | {
      alreadyRunning: null;
      start: Date;
      /** The start of the next entry the person already has, which the new one ends at. */
      until: Date | null;
      /** The person's clock on another ticket, ended at the new start. */
      switched: T | null;
      trimmed: { from: Date; to: Date }[];
    };

/**
 * AC-2, AC-5 and AC-12: where a clock starting at `start` goes among the person's entries (not
 * removed ones, any ticket). Time the server already holds wins.
 */
export function fitStart<T extends Held>(
  entries: T[],
  ticketId: string,
  start: Date,
): StartFit<T> {
  const running = entries.find((e) => e.endedAt === null) ?? null;
  // Another device already runs this ticket's clock. An earlier start (an offline replay) is not
  // that clock: it is fitted in front of it
  if (
    running &&
    running.repairTicketId === ticketId &&
    start >= running.startedAt
  ) {
    return { alreadyRunning: running };
  }
  const switched =
    running && running.repairTicketId !== ticketId && running.startedAt <= start
      ? running
      : null;
  const others = entries
    .filter((e) => e !== switched)
    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());

  let from = start;
  for (const e of others) {
    if (e.endedAt && e.startedAt <= from && e.endedAt > from) from = e.endedAt;
  }
  const next = others.find((e) => e.startedAt > from);
  return {
    alreadyRunning: null,
    start: from,
    until: next?.startedAt ?? null,
    switched,
    trimmed: from > start ? [{ from: start, to: from }] : [],
  };
}

export function earliest(...dates: (Date | null | undefined)[]): Date | null {
  const real = dates.filter((d): d is Date => d != null);
  return real.length
    ? new Date(Math.min(...real.map((d) => d.getTime())))
    : null;
}

export function secondsBetween(from: Date, to: Date): number {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / 1000));
}
