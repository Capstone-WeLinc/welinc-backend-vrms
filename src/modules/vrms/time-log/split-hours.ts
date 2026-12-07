import { Prisma } from '@prisma/client';

// Spec 0039, AC-22 and AC-23: how the logged time of a ticket is shared between its issues. The
// phone works the same rule out offline, so the cases in split-hours.spec.ts are its cases too.

export type SplitEntry = { startedAt: Date; endedAt: Date | null };
export type SplitIssue = {
  id: string;
  /** Every step's current checkedAt; null while unticked */
  steps: { checkedAt: Date | null }[];
};

/** Each issue's share in seconds. Everyone's time counts: two people for an hour are two hours. */
export function splitSeconds(
  entries: SplitEntry[],
  issues: SplitIssue[],
  now: Date,
): Map<string, number> {
  const spans = entries.map((e) => [
    e.startedAt.getTime(),
    (e.endedAt ?? now).getTime(),
  ]);
  const total = spans.reduce((sum, [a, b]) => sum + Math.max(0, b - a), 0);
  const ticks = issues
    .flatMap((issue) =>
      issue.steps.flatMap((s) =>
        s.checkedAt ? [{ at: s.checkedAt.getTime(), id: issue.id }] : [],
      ),
    )
    .sort((a, b) => a.at - b.at);
  const ticked = new Set(ticks.map((t) => t.id));

  // One issue takes it all; with an issue nobody ticked, the order says nothing, so split evenly
  if (issues.length < 2 || ticked.size < issues.length) {
    return new Map(
      issues.map((i) => [i.id, total / 1000 / issues.length] as const),
    );
  }

  // Each moment belongs to the issue of the first step ticked after it; after the last tick,
  // to that last tick's issue
  const share = new Map(issues.map((i) => [i.id, 0]));
  let from = -Infinity;
  ticks.forEach((tick, index) => {
    const to = index === ticks.length - 1 ? Infinity : tick.at;
    for (const [a, b] of spans) {
      const ms = Math.min(b, to) - Math.max(a, from);
      if (ms > 0) share.set(tick.id, share.get(tick.id)! + ms / 1000);
    }
    from = tick.at;
  });
  return share;
}

/** AC-23: to the nearest quarter hour, at least 0.25 for any time at all, at most 200. */
export function quarterHours(seconds: number): number {
  if (seconds <= 0) return 0;
  return Math.min(200, Math.max(0.25, Math.round(seconds / 900) / 4));
}

/** AC-21: what the send form starts from; nothing when nothing is logged. */
export function suggestedHours(
  entries: (SplitEntry & { removedAt: Date | null })[],
  issues: SplitIssue[],
  now: Date,
): { issueId: string; hours: number }[] {
  const shares = splitSeconds(
    entries.filter((e) => !e.removedAt),
    issues,
    now,
  );
  return [...shares]
    .map(([issueId, seconds]) => ({ issueId, hours: quarterHours(seconds) }))
    .filter((s) => s.hours > 0);
}

/** AC-24: stored on every issue at send, 0 when nothing was logged on the ticket. */
export async function writeLoggedHours(
  tx: Prisma.TransactionClient,
  ticketId: string,
  now: Date,
): Promise<void> {
  const issues = await tx.repairIssue.findMany({
    where: { repairTicketId: ticketId },
    select: { id: true, steps: { select: { checkedAt: true } } },
  });
  if (issues.length === 0) return;
  const entries = await tx.timeEntry.findMany({
    where: { repairTicketId: ticketId, removedAt: null },
    select: { startedAt: true, endedAt: true },
  });
  const shares = splitSeconds(
    entries,
    issues.map((i) => ({ id: i.id, steps: i.steps ?? [] })),
    now,
  );
  for (const [id, seconds] of shares) {
    await tx.repairIssue.update({
      where: { id },
      data: { loggedHours: quarterHours(seconds) },
    });
  }
}
