import { Prisma } from '@prisma/client';
import type { PermissionKey } from '../../../auth/permissions/catalog';
import type { ColumnDef, ReportContext } from '../report-types';

// Spec 0041: the SQL pieces every ticket based report shares. `t` is repair_tickets; values are
// always bound parameters.

export const TICKET_FROM = Prisma.sql`FROM repair_tickets t
  JOIN vehicles v ON v.id = t.vehicle_id
  JOIN garages g ON g.id = t.garage_id`;

/** The ticket filters present in `ctx`, plus the caller's row scope (AC-32). */
export function ticketWhere(
  ctx: Pick<ReportContext, 'scope' | 'filters'>,
): Prisma.Sql[] {
  const f = ctx.filters;
  const parts: Prisma.Sql[] = [ctx.scope];
  if (f.garageId) {
    parts.push(Prisma.sql`t.garage_id = ANY(${f.garageId}::uuid[])`);
  }
  if (f.status) {
    parts.push(
      Prisma.sql`t.repair_status = ANY(${f.status}::"RepairStatus"[])`,
    );
  }
  if (f.priority) {
    parts.push(Prisma.sql`t.priority = ANY(${f.priority}::"RepairPriority"[])`);
  }
  if (f.vehicleId) {
    parts.push(Prisma.sql`t.vehicle_id = ANY(${f.vehicleId}::uuid[])`);
  }
  if (f.mechanicId) {
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM ticket_assignments ta
      WHERE ta.repair_ticket_id = t.id AND ta.mechanic_id = ANY(${f.mechanicId}::uuid[]))`);
  }
  if (f.categoryId) {
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM repair_issues ri
      WHERE ri.repair_ticket_id = t.id AND ri.category_id = ANY(${f.categoryId}::uuid[]))`);
  }
  if (f.model) {
    // Spec 0051, AC-17 and AC-19: the truck's model key (lowercased make plus model)
    parts.push(modelOfTicket(f.model));
  }
  if (f.sourcing?.length === 1) {
    const has = Prisma.sql`EXISTS (SELECT 1 FROM outsourced_jobs j WHERE j.repair_ticket_id = t.id)`;
    parts.push(f.sourcing[0] === 'outsourced' ? has : Prisma.sql`NOT ${has}`);
  }
  if (f.shopId) {
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM outsourced_jobs j
      WHERE j.repair_ticket_id = t.id AND j.vmms_provider_id = ANY(${f.shopId}::uuid[]))`);
  }
  if (f.verifiedBy) {
    parts.push(
      Prisma.sql`t.verified_by_user_id = ANY(${f.verifiedBy}::uuid[])`,
    );
  }
  return parts;
}

export const allOf = (parts: Prisma.Sql[]) => Prisma.join(parts, ' AND ');

export function inPeriod(column: Prisma.Sql, ctx: ReportContext): Prisma.Sql {
  if (!ctx.period) return Prisma.sql`TRUE`;
  return Prisma.sql`(${column} >= ${ctx.period.from}::timestamptz AND ${column} < ${ctx.period.to}::timestamptz)`;
}

/** Days between two instants, one decimal. */
export const daysBetween = (from: Prisma.Sql, to: Prisma.Sql) =>
  Prisma.sql`ROUND((EXTRACT(EPOCH FROM (${to} - ${from})) / 86400)::numeric, 1)::float8`;

export const MECHANICS = Prisma.sql`(SELECT string_agg(m.name, ', ' ORDER BY ta.assigned_at, m.name)
  FROM ticket_assignments ta JOIN mechanics m ON m.id = ta.mechanic_id
  WHERE ta.repair_ticket_id = t.id)`;

export const ISSUE_TYPES = Prisma.sql`(SELECT string_agg(DISTINCT c.name, ', ')
  FROM repair_issues ri JOIN issue_categories c ON c.id = ri.category_id
  WHERE ri.repair_ticket_id = t.id)`;

export const MAIN_ISSUE = Prisma.sql`(SELECT ri.description FROM repair_issues ri
  WHERE ri.repair_ticket_id = t.id ORDER BY ri.created_at, ri.id LIMIT 1)`;

export const SHOP_NAME = Prisma.sql`(SELECT j.shop_name FROM outsourced_jobs j
  WHERE j.repair_ticket_id = t.id ORDER BY j.sent_at DESC, j.id DESC LIMIT 1)`;

export const PRIORITY_RANK = Prisma.sql`CASE t.priority WHEN 'CRITICAL' THEN 4 WHEN 'HIGH' THEN 3 WHEN 'MEDIUM' THEN 2 ELSE 1 END`;

export const DUE_SOURCE = Prisma.sql`CASE t.due_at_source WHEN 'MANUAL' THEN 'Set by hand'
  WHEN 'OUTSOURCE' THEN 'Shop return' WHEN 'PRIORITY' THEN 'Automatic'
  WHEN 'ISSUE_TYPE' THEN 'Automatic' END`;

/**
 * Spec 0049, AC-24: whole minutes a hold `h` lasted, an open one counted to now. Used per hold
 * (the Holds report) and summed per ticket (Repair tickets).
 */
export const holdMinutes = (ctx: Pick<ReportContext, 'now'>) =>
  Prisma.sql`FLOOR(EXTRACT(EPOCH FROM (COALESCE(h.ended_at, ${ctx.now}::timestamptz) - h.started_at)) / 60)`;

/** Spec 0049, AC-24: `t`'s holds that were not rejected: their total minutes and their count. */
export const ticketHoldMinutes = (ctx: Pick<ReportContext, 'now'>) =>
  Prisma.sql`(SELECT COALESCE(SUM(${holdMinutes(ctx)}), 0)::int FROM ticket_holds h
    WHERE h.repair_ticket_id = t.id AND h.decision <> 'REJECTED')`;
export const TICKET_HOLD_COUNT = Prisma.sql`(SELECT COUNT(*)::int FROM ticket_holds h
  WHERE h.repair_ticket_id = t.id AND h.decision <> 'REJECTED')`;

/** Spec 0049, AC-14: the expected date of `t`'s open hold (null when none). */
export const OPEN_HOLD_EXPECTED = Prisma.sql`(SELECT h.expected_at FROM ticket_holds h
  WHERE h.repair_ticket_id = t.id AND h.ended_at IS NULL LIMIT 1)`;

/**
 * Spec 0049, AC-14: the time `t` counts as late from: its open hold's expected date while On
 * hold, its due date otherwise.
 */
export const LATE_FROM = Prisma.sql`CASE WHEN t.repair_status = 'ON_HOLD'
  THEN ${OPEN_HOLD_EXPECTED} ELSE t.due_at END`;

/**
 * The SQL form of due-result.ts over `t` (its labels): used where a report filters, sorts or
 * summarizes on the result, so paging and counts agree with the shown value. Spec 0049, AC-14:
 * On hold is Overdue only past its open hold's expected date, and never Due soon.
 */
export function dueResultSql(
  ctx: Pick<ReportContext, 'dueSoonHours' | 'now'>,
): Prisma.Sql {
  // dueSoonAt: the window is the smaller of the setting and half the ticket's whole time
  const soonAt = Prisma.sql`t.due_at - LEAST(make_interval(hours => ${ctx.dueSoonHours}::int),
    GREATEST((t.due_at - t.created_at) / 2, interval '0'))`;
  return Prisma.sql`CASE
    WHEN t.repair_status = 'CANCELLED' THEN NULL
    WHEN t.repair_status = 'ON_HOLD' AND ${OPEN_HOLD_EXPECTED} < ${ctx.now}::timestamptz
      THEN 'OVERDUE'
    WHEN t.due_at IS NULL THEN 'NO_DUE_DATE'
    WHEN t.repair_status = 'CLOSED' THEN
      CASE WHEN t.closed_at <= t.due_at THEN 'ON_TIME' WHEN t.closed_at > t.due_at THEN 'LATE' END
    WHEN t.repair_status = 'ON_HOLD' THEN 'ON_TRACK'
    WHEN t.due_at < ${ctx.now}::timestamptz THEN 'OVERDUE'
    WHEN ${ctx.now}::timestamptz >= ${soonAt} THEN 'DUE_SOON'
    ELSE 'ON_TRACK' END`;
}

export const dueLabel = (code: Prisma.Sql) => Prisma.sql`CASE ${code}
  WHEN 'NO_DUE_DATE' THEN 'No due date' WHEN 'OVERDUE' THEN 'Overdue'
  WHEN 'DUE_SOON' THEN 'Due soon' WHEN 'ON_TRACK' THEN 'On track'
  WHEN 'ON_TIME' THEN 'On time' WHEN 'LATE' THEN 'Late' END`;

// ── Column shorthands ───────────────────────────────────────────────────────────

type ColumnOptions = Partial<Omit<ColumnDef, 'id' | 'label' | 'type'>>;

/** A column shown by default and sortable unless said otherwise. */
export function column(
  id: string,
  label: string,
  type: ColumnDef['type'],
  options: ColumnOptions = {},
): ColumnDef {
  return { id, label, type, default: true, sortable: true, ...options };
}

export const OPTIONAL = { default: false } as const;
export const MONEY: { requires: PermissionKey[] } = {
  requires: ['ticket.costs.view'],
};
export const OUTSIDE_MONEY: { requires: PermissionKey[] } = {
  requires: ['ticket.costs.view', 'ticket.outsource.costs'],
};

/** Some models already start with the make ("Isuzu Forward FRR"), so the make is added only when missing. */
export const MAKE_MODEL = Prisma.sql`CASE WHEN starts_with(lower(v.model), lower(v.make)) THEN v.model ELSE concat_ws(' ', v.make, v.model) END`;

/** Spec 0051, AC-17: the model key, `MAKE_MODEL` lowercased; trucks group by it. */
export const MODEL_KEY = Prisma.sql`lower(${MAKE_MODEL})`;

/** Spec 0051, AC-17 and AC-19: ticket `t`'s truck is one of these model keys. */
export function modelOfTicket(keys: string[]): Prisma.Sql {
  const lowered = keys.map((k) => k.toLowerCase());
  return Prisma.sql`EXISTS (SELECT 1 FROM vehicles v
    WHERE v.id = t.vehicle_id AND ${MODEL_KEY} = ANY(${lowered}::text[]))`;
}
