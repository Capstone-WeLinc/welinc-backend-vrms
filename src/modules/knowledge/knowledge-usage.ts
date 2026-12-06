import { FeedbackKind, OfferOutcome, Prisma } from '@prisma/client';
import {
  counted,
  fixedFirstTime,
  headline,
  loadUses,
  Period,
  periodStart,
  Use,
} from './knowledge-headline';

// Spec 0044 AC-17: the Usage breakdown. Every row counts everything in the period, handled or
// not; only Needs review reads open rows.

type Db = Prisma.TransactionClient;

const pct = (part: number, whole: number) =>
  whole === 0 ? null : Math.floor((part * 100) / whole);

const month = (d: Date) =>
  `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

export function monthlyTrend(uses: Use[]) {
  const by = new Map<string, { uses: number; fixedFirstTime: number }>();
  for (const u of uses.filter(counted)) {
    const row = by.get(month(u.closedAt)) ?? { uses: 0, fixedFirstTime: 0 };
    row.uses += 1;
    if (fixedFirstTime(u)) row.fixedFirstTime += 1;
    by.set(month(u.closedAt), row);
  }
  return [...by.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([m, v]) => ({ month: m, ...v }));
}

function countBy<T>(rows: T[], key: (r: T) => string) {
  const out = new Map<string, number>();
  for (const r of rows) out.set(key(r), (out.get(key(r)) ?? 0) + 1);
  return [...out.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

export async function loadUsage(
  db: Db,
  entryId: string,
  period: Period,
  minUses: number,
) {
  const since = periodStart(period);
  const [usesMap, offers, feedback, repeats] = await Promise.all([
    loadUses(db, [entryId], since),
    db.knowledgeOffer.findMany({
      where: { entryId, ...(since ? { shownAt: { gte: since } } : {}) },
      select: { outcome: true, resolvedAt: true },
    }),
    db.knowledgeFeedback.findMany({
      where: { entryId, ...(since ? { createdAt: { gte: since } } : {}) },
      select: { kind: true, reason: true },
    }),
    db.$queryRaw<
      Array<{
        fromTicketId: string;
        fromNumber: string;
        laterTicketId: string;
        laterNumber: string;
      }>
    >(Prisma.sql`
      SELECT ft.id AS "fromTicketId", ft.repair_number AS "fromNumber",
             lt.id AS "laterTicketId", lt.repair_number AS "laterNumber"
        FROM repair_issues i
        JOIN repair_tickets ft ON ft.id = i.repair_ticket_id
        JOIN repair_issues l ON l.repeat_of_issue_id = i.id
        JOIN repair_tickets lt ON lt.id = l.repair_ticket_id
       WHERE i.knowledge_entry_id = ${entryId}::uuid
         AND ft.repair_status = 'CLOSED' AND lt.repair_status <> 'CANCELLED'
         ${since ? Prisma.sql`AND ft.closed_at >= ${since}` : Prisma.empty}
       ORDER BY lt.created_at DESC
       LIMIT 50`),
  ]);
  const uses = usesMap.get(entryId) ?? [];
  const picked = offers.filter((o) => o.outcome === OfferOutcome.PICKED).length;
  const skipped = offers.filter(
    (o) => o.outcome === OfferOutcome.SKIPPED,
  ).length;
  const answered = uses.filter((u) => u.followed !== null);
  return {
    period,
    headline: headline(uses, minUses),
    uses: uses.length,
    suggested: offers.length,
    picked,
    skipped,
    skipShare: pct(skipped, picked + skipped),
    followed: {
      count: answered.filter((u) => u.followed).length,
      of: answered.length,
      share: pct(answered.filter((u) => u.followed).length, answered.length),
    },
    notFollowed: countBy(
      feedback.filter((f) => f.kind === FeedbackKind.NOT_FOLLOWED),
      (f) => f.reason,
    ),
    flags: countBy(
      feedback.filter((f) => f.kind === FeedbackKind.FLAG),
      (f) => f.reason,
    ),
    repeatRepairs: {
      count: uses.filter((u) => u.repeated).length,
      links: repeats,
    },
    returnedAtVerify: {
      count: uses.filter((u) => u.returned).length,
      of: uses.length,
    },
    trend: monthlyTrend(uses),
  };
}
