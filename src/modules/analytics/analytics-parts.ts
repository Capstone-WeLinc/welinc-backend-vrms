import { Prisma } from '@prisma/client';
import {
  allOf,
  MAKE_MODEL,
  MODEL_KEY,
  ticketWhere,
} from '../reports/report-definitions/ticket-sql';
import { partKeySql } from '../vrms/parts/part-link';
import { factsSql, type FactsContext } from './analytics-facts';
import { formatManilaDay, type DateStep } from './analytics-period';
import type {
  AnalyticsModelRow,
  AnalyticsPartRow,
  AnalyticsSeriesPoint,
  KeepOnHandRow,
} from './analytics-numbers';

// Spec 0051, AC-22 to AC-29: Parts replaced. Units on the itemized lines of closed tickets, over
// the page's own facts (`factsSql`: dates, filters, scope), grouped by the one part key
// (`partKeySql`). No peso figure is read here, so `analytics.view` is enough (AC-29).

const DAY_MS = 86_400_000;

export const TOP_PARTS = 10;
const TOP_MODELS = 7;
const KEEP_ON_HAND_DAYS = 90;
const KEEP_ON_HAND_MIN_DAYS = 30;
const KEEP_ON_HAND_MIN_REPAIRS = 2;

export type PartsRollup = { units: number; repairs: number };
export const EMPTY_PARTS_ROLLUP: PartsRollup = { units: 0, repairs: 0 };

const PARTS_COLUMNS = Prisma.sql`
  COALESCE(SUM(p.quantity), 0)::int AS "units",
  COUNT(DISTINCT p.ticket_id)::int AS "repairs"`;

/** One row per itemized part line of a closed ticket in either window. */
function partFactsSql(ctx: FactsContext): Prisma.Sql {
  return Prisma.sql`SELECT
    f.ticket_id,
    f.garage_id,
    f.vehicle_id,
    f.closed_at,
    f.is_current,
    rp.quantity,
    rp.part_id,
    btrim(rp.description) AS text,
    ${partKeySql(Prisma.sql`rp.part_id`, Prisma.sql`rp.description`)} AS part_key
  FROM (${factsSql(ctx)}) f
  JOIN repair_tickets ft ON ft.id = f.ticket_id AND ft.is_lump_sum = FALSE
  JOIN repair_parts rp ON rp.repair_ticket_id = f.ticket_id`;
}

/** AC-16: the list's current name, or the most used spelling of a typed part. */
const PART_NAME = Prisma.sql`COALESCE(
  (SELECT lv.name FROM lookup_values lv WHERE lv.id = MIN(p.part_id::text)::uuid),
  mode() WITHIN GROUP (ORDER BY p.text))`;
const PART_LISTED = Prisma.sql`BOOL_OR(p.part_id IS NOT NULL)`;

export async function queryPartsWindowRollups(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<{ current: PartsRollup; previous: PartsRollup }> {
  const rows = await tx.$queryRaw<(PartsRollup & { is_current: boolean })[]>`
    SELECT p.is_current, ${PARTS_COLUMNS}
    FROM (${partFactsSql(ctx)}) p
    GROUP BY p.is_current`;
  return {
    current: rows.find((r) => r.is_current) ?? EMPTY_PARTS_ROLLUP,
    previous: rows.find((r) => !r.is_current) ?? EMPTY_PARTS_ROLLUP,
  };
}

export async function queryPartsStepRollups(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
  bounds: Date[],
  isCurrent: boolean,
): Promise<Map<number, PartsRollup>> {
  if (bounds.length < 2) return new Map();
  const iso = bounds.map((d) => d.toISOString());
  const rows = await tx.$queryRaw<(PartsRollup & { step: number })[]>`
    SELECT width_bucket(p.closed_at, ${iso}::timestamptz[])::int AS step,
      ${PARTS_COLUMNS}
    FROM (${partFactsSql(ctx)}) p
    WHERE p.is_current = ${isCurrent}
    GROUP BY 1`;
  return new Map(rows.map((r) => [r.step, r]));
}

export type GaragePartsRow = PartsRollup & {
  id: string;
  name: string;
  is_current: boolean;
};

export async function queryPartsGarages(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<GaragePartsRow[]> {
  return tx.$queryRaw<GaragePartsRow[]>`
    SELECT p.garage_id::text AS id, g.name, p.is_current, ${PARTS_COLUMNS}
    FROM (${partFactsSql(ctx)}) p
    JOIN garages g ON g.id = p.garage_id
    GROUP BY p.garage_id, g.name, p.is_current`;
}

/** AC-24: units per truck model, top 7; `count` is 0 (it carries comebacks on `repeat`). */
export async function queryPartsModels(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<AnalyticsModelRow[]> {
  return tx.$queryRaw<AnalyticsModelRow[]>`
    SELECT
      ${MODEL_KEY} AS "key",
      mode() WITHIN GROUP (ORDER BY ${MAKE_MODEL}) AS "label",
      COUNT(DISTINCT p.vehicle_id)::int AS "trucks",
      COALESCE(SUM(p.quantity), 0)::int AS "value",
      COUNT(DISTINCT p.ticket_id)::int AS "sample",
      0 AS "count"
    FROM (${partFactsSql(ctx)}) p
    JOIN vehicles v ON v.id = p.vehicle_id
    WHERE p.is_current
    GROUP BY ${MODEL_KEY}
    ORDER BY "value" DESC, "sample" DESC, "label" ASC
    LIMIT ${TOP_MODELS}`;
}

/**
 * AC-25 and AC-26: the most replaced parts. A repair needed the part again when its truck got the
 * same part on another ticket that isn't cancelled, opened within `repeatDays` of the close. The
 * repair counts once however many lines of the part it has.
 */
export async function queryTopParts(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
  repeatDays: number,
  minRepairs: number,
): Promise<AnalyticsPartRow[]> {
  const laterKey = partKeySql(
    Prisma.sql`lp.part_id`,
    Prisma.sql`lp.description`,
  );
  const rows = await tx.$queryRaw<Omit<AnalyticsPartRow, 'neededAgainShare'>[]>`
    WITH facts AS (
      SELECT * FROM (${partFactsSql(ctx)}) x WHERE x.is_current
    ),
    again AS (
      SELECT u.part_key, COUNT(*)::int AS n
      FROM (
        SELECT DISTINCT ticket_id, vehicle_id, closed_at, part_key FROM facts
      ) u
      WHERE EXISTS (
        SELECT 1 FROM repair_tickets lt
        JOIN repair_parts lp ON lp.repair_ticket_id = lt.id
        WHERE lt.vehicle_id = u.vehicle_id
          AND lt.id <> u.ticket_id
          AND lt.repair_status <> 'CANCELLED'
          AND lt.is_lump_sum = FALSE
          AND lt.created_at > u.closed_at
          AND lt.created_at <= u.closed_at + make_interval(days => ${repeatDays}::int)
          AND ${laterKey} = u.part_key
      )
      GROUP BY u.part_key
    )
    SELECT
      p.part_key AS "key",
      ${PART_NAME} AS "name",
      ${PART_LISTED} AS "listed",
      ${PARTS_COLUMNS},
      COALESCE((SELECT a.n FROM again a WHERE a.part_key = p.part_key), 0)::int AS "neededAgain"
    FROM facts p
    GROUP BY p.part_key
    ORDER BY "units" DESC, "repairs" DESC, "name" ASC
    LIMIT ${TOP_PARTS}`;
  return rows.map((r) => ({
    ...r,
    neededAgainShare:
      r.repairs >= minRepairs && r.repairs > 0
        ? (r.neededAgain / r.repairs) * 100
        : null,
  }));
}

/** AC-28: closed repairs in the current window whose parts were saved as one lump sum. */
export async function queryLumpSumRepairs(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    SELECT COUNT(*)::int AS n
    FROM (${factsSql(ctx)}) f
    JOIN repair_tickets ft ON ft.id = f.ticket_id
    WHERE f.is_current AND ft.is_lump_sum = TRUE AND ft.parts_cost > 0`;
  return row?.n ?? 0;
}

const manilaDayStart = (at: Date) =>
  new Date(`${formatManilaDay(at)}T00:00:00+08:00`);

/** AC-27: the page's filters and scope over the last 90 days ending today, whatever its dates. */
export function keepOnHandContext(ctx: FactsContext): FactsContext {
  const today = manilaDayStart(ctx.now);
  const from = new Date(today.getTime() - (KEEP_ON_HAND_DAYS - 1) * DAY_MS);
  return {
    ...ctx,
    from,
    to: new Date(today.getTime() + DAY_MS),
    previousFrom: from,
    previousTo: from,
  };
}

/** AC-27: 90, or the days since the first closed repair in scope when fewer, never under 30. */
export function keepOnHandDays(firstClosed: Date | null, now: Date): number {
  if (!firstClosed) return KEEP_ON_HAND_MIN_DAYS;
  const days = Math.round(
    (manilaDayStart(now).getTime() - manilaDayStart(firstClosed).getTime()) /
      DAY_MS,
  );
  return Math.min(KEEP_ON_HAND_DAYS, Math.max(KEEP_ON_HAND_MIN_DAYS, days));
}

/** AC-27: "About N a month", rounded up. */
export function perMonth(units: number, windowDays: number): number {
  return Math.ceil((units * 30) / windowDays);
}

type HoldWait = { key: string; holds: number; heldDays: number };

/** Holds started in the window, per part they listed: how many, and whole days on hold. */
async function queryHoldWaits(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<HoldWait[]> {
  const where = allOf([
    Prisma.sql`h.started_at >= ${ctx.from}::timestamptz`,
    Prisma.sql`h.started_at < ${ctx.to}::timestamptz`,
    ...ticketWhere({ scope: ctx.scope, filters: pageFilters(ctx) }),
  ]);
  return tx.$queryRaw<HoldWait[]>`
    SELECT w.part_key AS "key", COUNT(*)::int AS "holds",
      FLOOR(SUM(w.seconds) / 86400)::int AS "heldDays"
    FROM (
      SELECT DISTINCT h.id,
        ${partKeySql(Prisma.sql`hp.part_id`, Prisma.sql`hp.name`)} AS part_key,
        GREATEST(0, EXTRACT(EPOCH FROM
          (COALESCE(h.ended_at, ${ctx.now}::timestamptz) - h.started_at))) AS seconds
      FROM ticket_hold_parts hp
      JOIN ticket_holds h ON h.id = hp.hold_id
      JOIN repair_tickets t ON t.id = h.repair_ticket_id
      WHERE ${where}
    ) w
    GROUP BY w.part_key`;
}

/** The page's Garage, Issue type and Truck model as Reports filters, as `factsSql` has them. */
function pageFilters(ctx: FactsContext) {
  return {
    ...(ctx.garageId ? { garageId: [ctx.garageId] } : {}),
    ...(ctx.categoryId ? { categoryId: [ctx.categoryId] } : {}),
    ...(ctx.modelKey ? { model: [ctx.modelKey] } : {}),
  };
}

/** AC-27: parts used on 2 or more closed repairs in the window, most used a month first. */
export async function queryKeepOnHand(
  tx: Prisma.TransactionClient,
  page: FactsContext,
): Promise<{ rows: KeepOnHandRow[]; lumpSumRepairs: number }> {
  const ctx = keepOnHandContext(page);
  const [first] = await tx.$queryRaw<{ at: Date | null }[]>`
    SELECT MIN(t.closed_at) AS at FROM repair_tickets t
    WHERE t.repair_status = 'CLOSED' AND ${ctx.scope}`;
  const used = await tx.$queryRaw<
    Omit<KeepOnHandRow, 'perMonth' | 'holds' | 'heldDays'>[]
  >`
    WITH facts AS (
      SELECT x.*, ${MODEL_KEY} AS model_key, ${MAKE_MODEL} AS model_name
      FROM (${partFactsSql(ctx)}) x
      JOIN vehicles v ON v.id = x.vehicle_id
      WHERE x.is_current
    )
    SELECT
      p.part_key AS "key",
      ${PART_NAME} AS "name",
      ${PART_LISTED} AS "listed",
      ${PARTS_COLUMNS},
      (SELECT array_agg(m.label ORDER BY m.units DESC, m.label) FROM (
        SELECT mode() WITHIN GROUP (ORDER BY f.model_name) AS label,
          SUM(f.quantity) AS units
        FROM facts f WHERE f.part_key = p.part_key
        GROUP BY f.model_key) m) AS "models"
    FROM facts p
    GROUP BY p.part_key
    HAVING COUNT(DISTINCT p.ticket_id) >= ${KEEP_ON_HAND_MIN_REPAIRS}`;
  const waits = new Map((await queryHoldWaits(tx, ctx)).map((w) => [w.key, w]));
  const days = keepOnHandDays(first?.at ?? null, ctx.now);
  const rows = used
    .map((r) => ({
      ...r,
      perMonth: perMonth(r.units, days),
      holds: waits.get(r.key)?.holds ?? 0,
      heldDays: waits.get(r.key)?.heldDays ?? 0,
    }))
    .sort(
      (a, b) =>
        b.perMonth - a.perMonth ||
        b.heldDays - a.heldDays ||
        a.name.localeCompare(b.name),
    )
    .slice(0, TOP_PARTS);
  return { rows, lumpSumRepairs: await queryLumpSumRepairs(tx, ctx) };
}

/** AC-23: a total, so every step has a value; the sample is its repairs. */
export function buildPartsSeries(
  currentSteps: DateStep[],
  currentByStep: ReadonlyMap<number, PartsRollup>,
  previousSteps: DateStep[],
  previousByStep: ReadonlyMap<number, PartsRollup>,
): AnalyticsSeriesPoint[] {
  return currentSteps.map((step, i) => {
    const cur = currentByStep.get(i + 1) ?? EMPTY_PARTS_ROLLUP;
    const prev =
      i < previousSteps.length
        ? (previousByStep.get(i + 1) ?? EMPTY_PARTS_ROLLUP)
        : null;
    return {
      from: formatManilaDay(step.from),
      to: formatManilaDay(step.to),
      value: cur.units,
      sample: cur.repairs,
      previous: prev?.units ?? null,
      previousSample: prev?.repairs ?? 0,
      parts: null,
    };
  });
}
