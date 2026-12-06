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

export const daysAgo = (days: number, now = new Date()) =>
  new Date(now.getTime() - days * 86_400_000);

export type Period = '90d' | '12m' | 'all';

export function periodStart(period: Period, now = new Date()): Date | null {
  if (period === 'all') return null;
  return daysAgo(period === '90d' ? 90 : 365, now);
}

/** Every use (a linked issue on a CLOSED ticket) of these guides, grouped by guide. */
export async function loadUses(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  entryIds: string[],
  since: Date | null,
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
       ${since ? Prisma.sql`AND t.closed_at >= ${since}` : Prisma.empty}`);
  for (const row of rows) out.get(row.entryId)?.push(row);
  return out;
}
