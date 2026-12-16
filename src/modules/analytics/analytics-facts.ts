import { Prisma } from '@prisma/client';
import {
  issueCountSql,
  issueMissedFirstTimeSql,
  isRepeatTicketSql,
  missedIssueCountSql,
} from '../reports/report-definitions/issue-outcome-sql';
import {
  allOf,
  daysBetween,
  dueResultSql,
  MAKE_MODEL,
  MODEL_KEY,
  modelOfTicket,
  ticketWhere,
} from '../reports/report-definitions/ticket-sql';
import type {
  AiRollup,
  AnalyticsChoice,
  AnalyticsGuideRow,
  AnalyticsModelChoice,
  AnalyticsTruckRow,
  TicketNumberKey,
  TicketRollup,
} from './analytics-numbers';

// Spec 0043, Backend pieces: `factsSql(ctx)` produces one row per closed ticket in either window,
// reusing Reports' row scope, turnaround days, due result, make/model and filter rules.

export type FactsContext = {
  from: Date;
  to: Date;
  previousFrom: Date;
  previousTo: Date;
  garageId?: string;
  categoryId?: string;
  // Spec 0051, AC-18: a truck model key
  modelKey?: string;
  dueSoonHours: number;
  now: Date;
  showCosts: boolean;
  showOutsideCosts: boolean;
  scope: Prisma.Sql;
};

export function factsSql(ctx: FactsContext): Prisma.Sql {
  const categoryIds = ctx.categoryId ? [ctx.categoryId] : undefined;
  const partsCost = ctx.showCosts
    ? Prisma.sql`COALESCE(t.parts_cost, 0)::numeric`
    : Prisma.sql`0::numeric`;
  const labourCost = ctx.showCosts
    ? Prisma.sql`COALESCE(t.labor_cost, 0)::numeric`
    : Prisma.sql`0::numeric`;
  const outsideCost = ctx.showOutsideCosts
    ? Prisma.sql`COALESCE(t.outsourced_cost, 0)::numeric`
    : Prisma.sql`0::numeric`;
  const totalCost = ctx.showCosts
    ? Prisma.sql`COALESCE(t.total_cost, 0)::numeric`
    : Prisma.sql`0::numeric`;

  const where = allOf([
    Prisma.sql`t.repair_status = 'CLOSED'`,
    Prisma.sql`((t.closed_at >= ${ctx.previousFrom}::timestamptz AND t.closed_at < ${ctx.previousTo}::timestamptz)
      OR (t.closed_at >= ${ctx.from}::timestamptz AND t.closed_at < ${ctx.to}::timestamptz))`,
    ...ticketWhere({
      scope: ctx.scope,
      filters: {
        ...(ctx.garageId ? { garageId: [ctx.garageId] } : {}),
        ...(ctx.categoryId ? { categoryId: [ctx.categoryId] } : {}),
        ...(ctx.modelKey ? { model: [ctx.modelKey] } : {}),
      },
    }),
  ]);

  return Prisma.sql`SELECT
    t.id AS ticket_id,
    t.garage_id,
    t.vehicle_id,
    t.closed_at,
    (t.closed_at >= ${ctx.from}::timestamptz) AS is_current,
    ${daysBetween(Prisma.sql`t.created_at`, Prisma.sql`t.closed_at`)} AS days,
    ${dueResultSql(ctx)} AS due_result,
    ${partsCost} AS parts_cost,
    ${labourCost} AS labour_cost,
    ${outsideCost} AS outside_cost,
    ${totalCost} AS total_cost,
    EXISTS (
      SELECT 1 FROM outsourced_jobs j
      WHERE j.repair_ticket_id = t.id AND j.state = 'CLOSED'
    ) AS has_closed_shop_job,
    ${isRepeatTicketSql(categoryIds)} AS is_repeat,
    ${issueCountSql(categoryIds)} AS issue_count,
    ${missedIssueCountSql(categoryIds)} AS missed_issue_count
  FROM repair_tickets t
  WHERE ${where}`;
}

export function aiFactsSql(ctx: FactsContext): Prisma.Sql {
  const parts: Prisma.Sql[] = [
    Prisma.sql`s.kind = 'KNOWN_FIX'`,
    Prisma.sql`s.match_by = 'MEANING'`,
    Prisma.sql`((s.shown_at >= ${ctx.previousFrom}::timestamptz AND s.shown_at < ${ctx.previousTo}::timestamptz)
      OR (s.shown_at >= ${ctx.from}::timestamptz AND s.shown_at < ${ctx.to}::timestamptz))`,
    ctx.scope,
  ];
  if (ctx.garageId) {
    parts.push(Prisma.sql`t.garage_id = ${ctx.garageId}::uuid`);
  }
  if (ctx.categoryId) {
    parts.push(Prisma.sql`ri.category_id = ${ctx.categoryId}::uuid`);
  }
  if (ctx.modelKey) parts.push(modelOfTicket([ctx.modelKey]));
  return Prisma.sql`SELECT
    s.id AS suggestion_id,
    s.shown_at,
    (s.shown_at >= ${ctx.from}::timestamptz) AS is_current,
    (s.accepted_at IS NOT NULL) AS is_used,
    t.garage_id,
    ri.category_id,
    s.knowledge_entry_id
  FROM ai_issue_suggestions s
  JOIN repair_tickets t ON t.id = s.repair_ticket_id
  JOIN repair_issues ri ON ri.id = s.repair_issue_id
  WHERE ${allOf(parts)}`;
}

const ROLLUP_COLUMNS = Prisma.sql`
  COUNT(*)::int AS "tickets",
  COUNT(*) FILTER (WHERE f.has_closed_shop_job)::int AS "outsideTickets",
  COALESCE(SUM(f.days), 0)::float8 AS "sumDays",
  ROUND(AVG(f.days)::numeric, 1)::float8 AS "avgDays",
  COUNT(*) FILTER (WHERE f.due_result = 'ON_TIME')::int AS "onTime",
  COUNT(*) FILTER (WHERE f.due_result = 'LATE')::int AS "late",
  ROUND(COALESCE(SUM(f.parts_cost), 0), 2)::float8 AS "partsCost",
  ROUND(COALESCE(SUM(f.labour_cost), 0), 2)::float8 AS "labourCost",
  ROUND(COALESCE(SUM(f.outside_cost), 0), 2)::float8 AS "outsideCost",
  ROUND(COALESCE(SUM(f.total_cost), 0), 2)::float8 AS "totalCost",
  COUNT(*) FILTER (WHERE f.is_repeat)::int AS "repeatTickets",
  COALESCE(SUM(f.issue_count), 0)::int AS "issues",
  COALESCE(SUM(f.missed_issue_count), 0)::int AS "missedIssues"`;

const AI_ROLLUP_COLUMNS = Prisma.sql`
  COUNT(*)::int AS "shown",
  COUNT(*) FILTER (WHERE a.is_used)::int AS "used"`;

export async function queryTicketWindowRollups(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<{ current: TicketRollup | null; previous: TicketRollup | null }> {
  const rows = await tx.$queryRaw<(TicketRollup & { is_current: boolean })[]>`
    SELECT f.is_current, ${ROLLUP_COLUMNS}
    FROM (${factsSql(ctx)}) f
    GROUP BY f.is_current`;
  return {
    current: rows.find((r) => r.is_current) ?? null,
    previous: rows.find((r) => !r.is_current) ?? null,
  };
}

export async function queryTicketStepRollups(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
  bounds: Date[],
  isCurrent: boolean,
): Promise<Map<number, TicketRollup>> {
  if (bounds.length < 2) return new Map();
  const iso = bounds.map((d) => d.toISOString());
  const rows = await tx.$queryRaw<(TicketRollup & { step: number })[]>`
    SELECT width_bucket(f.closed_at, ${iso}::timestamptz[])::int AS step,
      ${ROLLUP_COLUMNS}
    FROM (${factsSql(ctx)}) f
    WHERE f.is_current = ${isCurrent}
    GROUP BY 1`;
  return new Map(rows.map((r) => [r.step, r]));
}

export type GarageTicketRollupRow = TicketRollup & {
  id: string;
  name: string;
  is_current: boolean;
};

export async function queryTicketGarageRollups(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<GarageTicketRollupRow[]> {
  return tx.$queryRaw<GarageTicketRollupRow[]>`
    SELECT f.garage_id::text AS id, g.name, f.is_current, ${ROLLUP_COLUMNS}
    FROM (${factsSql(ctx)}) f
    JOIN garages g ON g.id = f.garage_id
    GROUP BY f.garage_id, g.name, f.is_current`;
}

export type IssueTypeTicketRollupRow = TicketRollup & {
  id: string | null;
  name: string;
};

export async function queryTicketIssueTypeRollups(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<IssueTypeTicketRollupRow[]> {
  return tx.$queryRaw<IssueTypeTicketRollupRow[]>`
    SELECT
      tc.category_id::text AS id,
      COALESCE(c.name, 'No type') AS name,
      COUNT(*)::int AS "tickets",
      COUNT(*) FILTER (WHERE f.has_closed_shop_job)::int AS "outsideTickets",
      COALESCE(SUM(f.days), 0)::float8 AS "sumDays",
      ROUND(AVG(f.days)::numeric, 1)::float8 AS "avgDays",
      COUNT(*) FILTER (WHERE f.due_result = 'ON_TIME')::int AS "onTime",
      COUNT(*) FILTER (WHERE f.due_result = 'LATE')::int AS "late",
      ROUND(COALESCE(SUM(f.parts_cost), 0), 2)::float8 AS "partsCost",
      ROUND(COALESCE(SUM(f.labour_cost), 0), 2)::float8 AS "labourCost",
      ROUND(COALESCE(SUM(f.outside_cost), 0), 2)::float8 AS "outsideCost",
      ROUND(COALESCE(SUM(f.total_cost), 0), 2)::float8 AS "totalCost",
      COUNT(*) FILTER (WHERE tc.has_repeat)::int AS "repeatTickets",
      COALESCE(SUM(tc.issues), 0)::int AS "issues",
      COALESCE(SUM(tc.missed_issues), 0)::int AS "missedIssues"
    FROM (${factsSql(ctx)}) f
    JOIN (
      SELECT
        ri.repair_ticket_id,
        ri.category_id,
        BOOL_OR(ri.repeat_of_issue_id IS NOT NULL) AS has_repeat,
        COUNT(*)::int AS issues,
        COUNT(*) FILTER (WHERE ${issueMissedFirstTimeSql(Prisma.raw('ri'))})::int AS missed_issues
      FROM repair_issues ri
      ${ctx.categoryId ? Prisma.sql`WHERE ri.category_id = ${ctx.categoryId}::uuid` : Prisma.empty}
      GROUP BY ri.repair_ticket_id, ri.category_id
    ) tc ON tc.repair_ticket_id = f.ticket_id
    LEFT JOIN issue_categories c ON c.id = tc.category_id
    WHERE f.is_current
    GROUP BY tc.category_id, c.name`;
}

function truckValueSql(key: TicketNumberKey): Prisma.Sql {
  switch (key) {
    case 'closed':
      return Prisma.sql`COUNT(*)::int`;
    case 'days':
      return Prisma.sql`ROUND(COALESCE(SUM(f.days), 0)::numeric, 1)::float8`;
    case 'ontime':
      return Prisma.sql`COUNT(*) FILTER (WHERE f.due_result = 'LATE')::int`;
    case 'spend':
      return Prisma.sql`ROUND(COALESCE(SUM(f.total_cost), 0), 2)::float8`;
    case 'repeat':
      return Prisma.sql`COUNT(*) FILTER (WHERE f.is_repeat)::int`;
    case 'first':
      return Prisma.sql`COALESCE(SUM(f.missed_issue_count), 0)::int`;
  }
}

export async function queryTicketTrucks(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
  key: TicketNumberKey,
): Promise<AnalyticsTruckRow[]> {
  if (key === 'spend' && !ctx.showCosts) return [];
  return tx.$queryRaw<AnalyticsTruckRow[]>`
    SELECT
      x."vehicleId",
      x."plate",
      x."model",
      x."garage",
      x."repairs",
      x."value"
    FROM (
      SELECT
        f.vehicle_id::text AS "vehicleId",
        v.plate_number AS "plate",
        ${MAKE_MODEL} AS "model",
        (array_agg(g.name ORDER BY f.closed_at DESC, f.ticket_id DESC))[1] AS "garage",
        COUNT(*)::int AS "repairs",
        ${truckValueSql(key)} AS "value"
      FROM (${factsSql(ctx)}) f
      JOIN vehicles v ON v.id = f.vehicle_id
      JOIN garages g ON g.id = f.garage_id
      WHERE f.is_current
      GROUP BY f.vehicle_id, v.plate_number, v.make, v.model
    ) x
    WHERE x."value" > 0
    ORDER BY x."value" DESC, x."repairs" DESC, x."plate" ASC
    LIMIT 7`;
}

/**
 * Spec 0051, AC-20: one row per truck model (the model key) over the current window, with its
 * repair rollup; the caller measures it like the headline. Trucks are those repaired in it.
 */
export type ModelTicketRollupRow = TicketRollup & {
  key: string;
  label: string;
  trucks: number;
};

export async function queryTicketModelRollups(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<ModelTicketRollupRow[]> {
  return tx.$queryRaw<ModelTicketRollupRow[]>`
    SELECT
      ${MODEL_KEY} AS "key",
      mode() WITHIN GROUP (ORDER BY ${MAKE_MODEL}) AS "label",
      COUNT(DISTINCT f.vehicle_id)::int AS "trucks",
      ${ROLLUP_COLUMNS}
    FROM (${factsSql(ctx)}) f
    JOIN vehicles v ON v.id = f.vehicle_id
    WHERE f.is_current
    GROUP BY ${MODEL_KEY}`;
}

export async function queryAiWindowRollups(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<{ current: AiRollup | null; previous: AiRollup | null }> {
  const rows = await tx.$queryRaw<(AiRollup & { is_current: boolean })[]>`
    SELECT a.is_current, ${AI_ROLLUP_COLUMNS}
    FROM (${aiFactsSql(ctx)}) a
    GROUP BY a.is_current`;
  return {
    current: rows.find((r) => r.is_current) ?? null,
    previous: rows.find((r) => !r.is_current) ?? null,
  };
}

export async function queryAiStepRollups(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
  bounds: Date[],
  isCurrent: boolean,
): Promise<Map<number, AiRollup>> {
  if (bounds.length < 2) return new Map();
  const iso = bounds.map((d) => d.toISOString());
  const rows = await tx.$queryRaw<(AiRollup & { step: number })[]>`
    SELECT width_bucket(a.shown_at, ${iso}::timestamptz[])::int AS step,
      ${AI_ROLLUP_COLUMNS}
    FROM (${aiFactsSql(ctx)}) a
    WHERE a.is_current = ${isCurrent}
    GROUP BY 1`;
  return new Map(rows.map((r) => [r.step, r]));
}

export type GarageAiRollupRow = AiRollup & {
  id: string;
  name: string;
  is_current: boolean;
};

export async function queryAiGarageRollups(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<GarageAiRollupRow[]> {
  return tx.$queryRaw<GarageAiRollupRow[]>`
    SELECT a.garage_id::text AS id, g.name, a.is_current, ${AI_ROLLUP_COLUMNS}
    FROM (${aiFactsSql(ctx)}) a
    JOIN garages g ON g.id = a.garage_id
    GROUP BY a.garage_id, g.name, a.is_current`;
}

export type IssueTypeAiRollupRow = AiRollup & {
  id: string | null;
  name: string;
};

export async function queryAiIssueTypeRollups(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<IssueTypeAiRollupRow[]> {
  return tx.$queryRaw<IssueTypeAiRollupRow[]>`
    SELECT
      a.category_id::text AS id,
      COALESCE(c.name, 'No type') AS name,
      ${AI_ROLLUP_COLUMNS}
    FROM (${aiFactsSql(ctx)}) a
    LEFT JOIN issue_categories c ON c.id = a.category_id
    WHERE a.is_current
    GROUP BY a.category_id, c.name`;
}

export async function queryAiGuides(
  tx: Prisma.TransactionClient,
  ctx: FactsContext,
): Promise<AnalyticsGuideRow[]> {
  return tx.$queryRaw<AnalyticsGuideRow[]>`
    SELECT
      k.id::text AS "entryId",
      k.name AS "name",
      COUNT(*)::int AS "shown",
      COUNT(*) FILTER (WHERE a.is_used)::int AS "used"
    FROM (${aiFactsSql(ctx)}) a
    JOIN knowledge_entries k ON k.id = a.knowledge_entry_id
    WHERE a.is_current
    GROUP BY k.id, k.name
    ORDER BY COUNT(*) DESC, k.name ASC
    LIMIT 7`;
}

export async function queryAnalyticsChoices(
  tx: Prisma.TransactionClient,
  scope: Prisma.Sql,
  // Spec 0046, AC-21: a limited caller's garages; null lists every garage
  garageIds: readonly string[] | null = null,
): Promise<{
  garages: AnalyticsChoice[];
  issueTypes: AnalyticsChoice[];
  models: AnalyticsModelChoice[];
}> {
  const theirs =
    garageIds === null
      ? Prisma.sql`TRUE`
      : garageIds.length === 0
        ? Prisma.sql`FALSE`
        : Prisma.sql`g.id IN (${Prisma.join(
            garageIds.map((id) => Prisma.sql`${id}::uuid`),
          )})`;
  const garages = await tx.$queryRaw<AnalyticsChoice[]>`
    SELECT g.id::text AS id, g.name
    FROM garages g
    WHERE ${theirs}
      AND ((g.is_active = TRUE AND g.deleted_at IS NULL)
       OR EXISTS (
         SELECT 1 FROM repair_tickets t
         WHERE t.garage_id = g.id
           AND t.repair_status = 'CLOSED'
           AND ${scope}
       ))
    ORDER BY g.name ASC`;
  const issueTypes = await tx.$queryRaw<AnalyticsChoice[]>`
    SELECT c.id::text AS id, c.name
    FROM issue_categories c
    WHERE c.is_active = TRUE
       OR EXISTS (
         SELECT 1 FROM repair_issues ri
         JOIN repair_tickets t ON t.id = ri.repair_ticket_id
         WHERE ri.category_id = c.id
           AND t.repair_status = 'CLOSED'
           AND ${scope}
       )
    ORDER BY c.sort_order ASC, c.name ASC`;
  // Spec 0051, AC-18: models with an active truck in the viewer's garages, or a closed repair
  // in their scope; `trucks` counts the active trucks
  const vehicleTheirs =
    garageIds === null
      ? Prisma.sql`TRUE`
      : garageIds.length === 0
        ? Prisma.sql`FALSE`
        : Prisma.sql`v.garage_id IN (${Prisma.join(
            garageIds.map((id) => Prisma.sql`${id}::uuid`),
          )})`;
  const models = await tx.$queryRaw<AnalyticsModelChoice[]>`
    SELECT
      ${MODEL_KEY} AS "id",
      mode() WITHIN GROUP (ORDER BY ${MAKE_MODEL}) AS "name",
      COUNT(*) FILTER (
        WHERE v.is_active = TRUE AND v.deleted_at IS NULL AND ${vehicleTheirs}
      )::int AS "trucks"
    FROM vehicles v
    WHERE (v.is_active = TRUE AND v.deleted_at IS NULL AND ${vehicleTheirs})
       OR EXISTS (
         SELECT 1 FROM repair_tickets t
         WHERE t.vehicle_id = v.id AND t.repair_status = 'CLOSED' AND ${scope}
       )
    GROUP BY ${MODEL_KEY}
    ORDER BY mode() WITHIN GROUP (ORDER BY ${MAKE_MODEL}) ASC`;
  return { garages, issueTypes, models };
}
