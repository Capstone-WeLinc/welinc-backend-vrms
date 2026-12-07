import { FeedbackKind, OfferOutcome, Prisma } from '@prisma/client';
import {
  counted,
  fixedFirstTime,
  headline,
  headlineCounts,
  loadUses,
  Period,
  Range,
  Use,
} from './knowledge-headline';

// Spec 0044 AC-17: the Usage breakdown. Every row counts everything in the period, handled or
// not; only Needs review reads open rows.

type Db = Prisma.TransactionClient;

const pct = (part: number, whole: number) =>
  whole === 0 ? null : Math.floor((part * 100) / whole);

export type TrendBucket = 'day' | 'week' | 'month';

const DAY_MS = 86_400_000;
const MANILA_MS = 8 * 3_600_000;
/** The Manila calendar day of an instant, as a UTC midnight Date (so day math has no zone). */
const manilaDay = (d: Date) => {
  const m = new Date(d.getTime() + MANILA_MS);
  return new Date(
    Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate()),
  );
};
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Days up to a month show daily bars, up to about six months weekly bars (Monday first), longer monthly. */
export function trendBucket(days: number): TrendBucket {
  if (days <= 31) return 'day';
  if (days <= 184) return 'week';
  return 'month';
}

function bucketStart(day: Date, bucket: TrendBucket): Date {
  if (bucket === 'day') return day;
  if (bucket === 'week') {
    const back = (day.getUTCDay() + 6) % 7; // Monday = 0
    return new Date(day.getTime() - back * DAY_MS);
  }
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1));
}

function nextStart(start: Date, bucket: TrendBucket): Date {
  if (bucket === 'day') return new Date(start.getTime() + DAY_MS);
  if (bucket === 'week') return new Date(start.getTime() + 7 * DAY_MS);
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
}

/**
 * Uses per day, week or month for the chosen period, every bucket present (zeros included) so the
 * chart shows the whole range. All time starts at the first use. `start` is the bucket's first
 * Manila day; `month` stays for older clients.
 */
export function periodTrend(
  uses: Use[],
  from: Date | null,
  toExclusive: Date | null,
  now = new Date(),
) {
  const rated = uses.filter(counted);
  const lastDay = manilaDay(new Date((toExclusive ?? now).getTime() - 1));
  const firstUse = rated.reduce<Date | null>(
    (min, u) => (!min || u.closedAt < min ? u.closedAt : min),
    null,
  );
  const firstDay = from
    ? manilaDay(from)
    : firstUse
      ? manilaDay(firstUse)
      : lastDay;
  const days =
    Math.round((lastDay.getTime() - firstDay.getTime()) / DAY_MS) + 1;
  const bucket = trendBucket(days);
  const rows = new Map<
    string,
    {
      start: string;
      month: string;
      uses: number;
      fixedFirstTime: number;
      cameBack: number;
    }
  >();
  for (
    let s = bucketStart(firstDay, bucket);
    s.getTime() <= lastDay.getTime();
    s = nextStart(s, bucket)
  ) {
    rows.set(iso(s), {
      start: iso(s),
      month: iso(s).slice(0, 7),
      uses: 0,
      fixedFirstTime: 0,
      cameBack: 0,
    });
  }
  for (const u of rated) {
    const key = iso(bucketStart(manilaDay(u.closedAt), bucket));
    const row = rows.get(key);
    if (!row) continue;
    row.uses += 1;
    if (fixedFirstTime(u)) row.fixedFirstTime += 1;
    else row.cameBack += 1;
  }
  return { bucket, rows: [...rows.values()] };
}

function countBy<T>(rows: T[], key: (r: T) => string) {
  const out = new Map<string, number>();
  for (const r of rows) out.set(key(r), (out.get(key(r)) ?? 0) + 1);
  return [...out.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

/** Suggested, picked or skipped, followed to the end or stopped early, fixed first time or came back. */
export function funnel(offers: { outcome: OfferOutcome }[], uses: Use[]) {
  const tried = uses.filter(counted);
  const fixed = tried.filter(fixedFirstTime).length;
  return {
    suggested: offers.length,
    picked: offers.filter((o) => o.outcome === OfferOutcome.PICKED).length,
    skipped: offers.filter((o) => o.outcome === OfferOutcome.SKIPPED).length,
    followedToEnd: tried.length,
    stoppedEarly: uses.length - tried.length,
    fixedFirstTime: fixed,
    cameBack: tried.length - fixed,
  };
}

export async function loadUsage(
  db: Db,
  entryId: string,
  period: Period,
  minUses: number,
  range: Range = { from: null, to: null },
  repeatWindowDays = 30,
) {
  const since = range.from;
  const until = range.to;
  const within = {
    ...(since ? { gte: since } : {}),
    ...(until ? { lt: until } : {}),
  };
  const [usesMap, offers, feedback, repeats] = await Promise.all([
    loadUses(db, [entryId], since, until),
    db.knowledgeOffer.findMany({
      where: { entryId, shownAt: within },
      select: { outcome: true, resolvedAt: true },
    }),
    db.knowledgeFeedback.findMany({
      where: { entryId, createdAt: within },
      select: { kind: true, reason: true },
    }),
    db.$queryRaw<
      Array<{
        fromTicketId: string;
        fromNumber: string;
        laterTicketId: string;
        laterNumber: string;
        plate: string;
        make: string | null;
        model: string;
        garage: string | null;
        backAfterDays: number;
      }>
    >(Prisma.sql`
      SELECT ft.id AS "fromTicketId", ft.repair_number AS "fromNumber",
             lt.id AS "laterTicketId", lt.repair_number AS "laterNumber",
             v.plate_number AS "plate", v.make AS "make", v.model AS "model",
             g.name AS "garage",
             GREATEST(0, floor(extract(epoch FROM lt.created_at - ft.closed_at) / 86400))::int AS "backAfterDays"
        FROM repair_issues i
        JOIN repair_tickets ft ON ft.id = i.repair_ticket_id
        JOIN vehicles v ON v.id = ft.vehicle_id
        LEFT JOIN garages g ON g.id = v.garage_id
        JOIN repair_issues l ON l.repeat_of_issue_id = i.id
        JOIN repair_tickets lt ON lt.id = l.repair_ticket_id
       WHERE i.knowledge_entry_id = ${entryId}::uuid
         AND ft.repair_status = 'CLOSED' AND lt.repair_status <> 'CANCELLED'
         ${since ? Prisma.sql`AND ft.closed_at >= ${since}` : Prisma.empty}
         ${until ? Prisma.sql`AND ft.closed_at < ${until}` : Prisma.empty}
       ORDER BY lt.created_at DESC
       LIMIT 50`),
  ]);
  const uses = usesMap.get(entryId) ?? [];
  const picked = offers.filter((o) => o.outcome === OfferOutcome.PICKED).length;
  const skipped = offers.filter(
    (o) => o.outcome === OfferOutcome.SKIPPED,
  ).length;
  const answered = uses.filter((u) => u.followed !== null);
  const trend = periodTrend(uses, since, until);
  return {
    period,
    range: {
      from: since,
      // the last included day, for the "Showing Jul 1 to Dec 6" line
      to: until ? new Date(until.getTime() - 1) : null,
    },
    repeatWindowDays,
    funnel: funnel(offers, uses),
    ...headlineCounts(uses),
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
    trendBucket: trend.bucket,
    trend: trend.rows,
  };
}
