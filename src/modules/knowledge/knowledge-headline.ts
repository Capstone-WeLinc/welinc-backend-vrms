import { Prisma } from '@prisma/client';

// Spec 0044, AC-20: the one headline number. Counted from rows on every read, never stored.

export type Use = {
  entryId: string;
  issueId: string;
  ticketId: string;
  closedAt: Date;
  followed: boolean | null;
  returned: boolean;
  /** A later issue on the same truck points back to this one. */
  repeated: boolean;
};

/** A use where the guide wasn't followed neither helps nor hurts. */
export const counted = (u: Use) => u.followed !== false;

export const fixedFirstTime = (u: Use) => !u.returned && !u.repeated;

/** Whole percent rounded down, or null below the minimum ("Not enough uses yet"). */
export function headline(uses: Use[], minUses: number): number | null {
  const tried = uses.filter(counted);
  if (tried.length < minUses) return null;
  return Math.floor((tried.filter(fixedFirstTime).length * 100) / tried.length);
}

/** The counts behind the headline: the denominator actually used and the share that stayed fixed. */
export function headlineCounts(uses: Use[]) {
  const tried = uses.filter(counted);
  return {
    ratedUses: tried.length,
    fixedFirstTimeCount: tried.filter(fixedFirstTime).length,
  };
}

export const daysAgo = (days: number, now = new Date()) =>
  new Date(now.getTime() - days * 86_400_000);

export type Period = '30d' | '90d' | '3m' | '12m' | 'ytd' | 'all';

const MANILA_OFFSET_MS = 8 * 3_600_000;

/** The instant a Manila calendar day (YYYY-MM-DD) starts. */
export const manilaDayStart = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) - MANILA_OFFSET_MS);

const manilaYear = (now: Date) =>
  new Date(now.getTime() + MANILA_OFFSET_MS).getUTCFullYear();

export function periodStart(period: Period, now = new Date()): Date | null {
  switch (period) {
    case 'all':
      return null;
    case '30d':
      return daysAgo(30, now);
    case '90d':
    case '3m':
      return daysAgo(90, now);
    case 'ytd':
      return manilaDayStart(`${manilaYear(now)}-01-01`);
    default:
      return daysAgo(365, now);
  }
}

export type Range = { from: Date | null; to: Date | null };

const MAX_RANGE_DAYS = 800;

/** A message when the custom range is unusable, else null. Both days are needed and must be real. */
export function customRangeError(from?: string, to?: string): string | null {
  if (!from && !to) return null;
  if (!from || !to) return 'Give both from and to.';
  const real = (d: string) =>
    new Date(`${d}T00:00:00.000Z`).toISOString().startsWith(d);
  if (!real(from) || !real(to)) return 'from and to must be real dates.';
  if (from > to) return 'from must not be after to.';
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
  if (days > MAX_RANGE_DAYS)
    return `The range is at most ${MAX_RANGE_DAYS} days.`;
  return null;
}

/** A preset, or a custom range of Manila days (both ends included). */
export function resolveRange(
  period: Period,
  custom?: { from?: string; to?: string },
  now = new Date(),
): Range {
  if (custom?.from || custom?.to) {
    return {
      from: custom.from ? manilaDayStart(custom.from) : null,
      to: custom.to
        ? new Date(manilaDayStart(custom.to).getTime() + 86_400_000)
        : null,
    };
  }
  return { from: periodStart(period, now), to: null };
}

/** Every use (a linked issue on a CLOSED ticket) of these guides, grouped by guide. */
export async function loadUses(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  entryIds: string[],
  since: Date | null,
  until: Date | null = null,
): Promise<Map<string, Use[]>> {
  const out = new Map<string, Use[]>(entryIds.map((id) => [id, []]));
  if (entryIds.length === 0) return out;
  const rows = await db.$queryRaw<Use[]>(Prisma.sql`
    SELECT i.knowledge_entry_id AS "entryId", i.id AS "issueId", t.id AS "ticketId",
           t.closed_at AS "closedAt", i.followed_known_fix AS "followed",
           (i.first_returned_at IS NOT NULL) AS "returned",
           EXISTS (SELECT 1 FROM repair_issues l
                     JOIN repair_tickets lt ON lt.id = l.repair_ticket_id
                    WHERE l.repeat_of_issue_id = i.id
                      AND lt.repair_status <> 'CANCELLED') AS "repeated"
      FROM repair_issues i
      JOIN repair_tickets t ON t.id = i.repair_ticket_id
     WHERE i.knowledge_entry_id = ANY(${entryIds}::uuid[])
       AND t.repair_status = 'CLOSED' AND t.closed_at IS NOT NULL
       ${since ? Prisma.sql`AND t.closed_at >= ${since}` : Prisma.empty}
       ${until ? Prisma.sql`AND t.closed_at < ${until}` : Prisma.empty}`);
  for (const row of rows) out.get(row.entryId)?.push(row);
  return out;
}
