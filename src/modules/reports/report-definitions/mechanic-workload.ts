import { Prisma } from '@prisma/client';
import type { PermissionKey } from '../../../auth/permissions/catalog';
import { usualHoursSql } from '../../knowledge/knowledge-stats';
import { OPEN_STATUSES } from '../../vrms/ticket-statuses';
import type { ReportContext, ReportDefinition } from '../report-types';
import { onTimePercent } from '../due-result';
import { allOf, column, inPeriod, ticketWhere } from './ticket-sql';

// Spec 0041, AC-12: one row per roster mechanic (active and assignable). Ticket counts follow
// the caller's row scope and the filters. The labour columns (spec 0039, AC-32) need
// reports.labour.view.

const LABOUR: { requires: PermissionKey[] } = {
  requires: ['reports.labour.view'],
};

/** Fewer rated tickets than this show no efficiency: one quick job would read as 195%. */
const MIN_RATED_TICKETS = 3;

/** Each rostered mechanic's tickets under the scope and filters, one row per assignment. */
function assignments(ctx: ReportContext): Prisma.Sql {
  // The mechanic filter picks rows (below), not which tickets count
  const { mechanicId: _picked, ...filters } = ctx.filters;
  void _picked;
  return Prisma.sql`SELECT ta.mechanic_id, t.id, t.repair_status, t.created_at, t.closed_at, t.due_at
    FROM ticket_assignments ta JOIN repair_tickets t ON t.id = ta.repair_ticket_id
    WHERE ${allOf(ticketWhere({ ...ctx, filters }))}`;
}

function roster(ctx: ReportContext): Prisma.Sql {
  const parts = [Prisma.sql`m.is_active`, Prisma.sql`m.assignable`];
  if (ctx.filters.mechanicId) {
    parts.push(Prisma.sql`m.id = ANY(${ctx.filters.mechanicId}::uuid[])`);
  }
  // Spec 0046, Coverage: a limited caller's rows are people at home in their garages, or with an
  // assignment in their scope
  if (ctx.garages) {
    parts.push(Prisma.sql`(m.garage_id = ANY(${[...ctx.garages]}::uuid[])
      OR EXISTS (SELECT 1 FROM ticket_assignments sa
        JOIN repair_tickets t ON t.id = sa.repair_ticket_id
        WHERE sa.mechanic_id = m.id AND ${ctx.scope}))`);
  }
  return allOf(parts);
}

/** Move M6: Return to mechanic. */
const SENT_BACK = JSON.stringify([
  { field: 'repairStatus', before: 'FOR_VERIFICATION', after: 'IN_PROGRESS' },
]);

/**
 * Spec 0039, AC-32: per mechanic, two figures on two bases. Logged hours and tickets worked count
 * the time inside the period. Efficiency reads tickets closed in the period whose every issue has
 * a usual time, with each ticket's whole logged time: the usual hours split by each person's share
 * of the time, over the hours they took.
 */
function labour(ctx: ReportContext): Prisma.Sql {
  const { mechanicId: _picked, ...filters } = ctx.filters;
  void _picked;
  const tickets = allOf(ticketWhere({ ...ctx, filters }));
  const end = Prisma.sql`COALESCE(e.ended_at, ${ctx.now}::timestamptz)`;
  const from = ctx.period?.from ?? new Date(0);
  const to = ctx.period?.to ?? ctx.now;
  const clipped = Prisma.sql`EXTRACT(EPOCH FROM (LEAST(${end}, ${to}::timestamptz) - GREATEST(e.started_at, ${from}::timestamptz)))`;
  const { minSamples, gapPercent } = ctx.usualTime;
  return Prisma.sql`SELECT m.id AS mechanic_id, worked.seconds, worked.tickets,
      eff.usual_hours, eff.hours, eff.tickets AS rated
    FROM mechanics m
    LEFT JOIN (
      SELECT e.mechanic_id, SUM(${clipped}) AS seconds, COUNT(DISTINCT t.id)::int AS tickets
      FROM time_entries e JOIN repair_tickets t ON t.id = e.repair_ticket_id
      WHERE e.removed_at IS NULL AND ${clipped} > 0 AND ${tickets}
      GROUP BY e.mechanic_id
    ) worked ON worked.mechanic_id = m.id
    LEFT JOIN (
      SELECT p.mechanic_id, SUM(u.usual * p.seconds / p.total) AS usual_hours,
        SUM(p.seconds) / 3600 AS hours, COUNT(*)::int AS tickets
      FROM (
        SELECT e.repair_ticket_id, e.mechanic_id, SUM(EXTRACT(EPOCH FROM (${end} - e.started_at))) AS seconds,
          SUM(SUM(EXTRACT(EPOCH FROM (${end} - e.started_at)))) OVER (PARTITION BY e.repair_ticket_id) AS total
        FROM time_entries e
        WHERE e.removed_at IS NULL
        GROUP BY e.repair_ticket_id, e.mechanic_id
      ) p
      JOIN (
        SELECT t.id, SUM(h.hours) AS usual
        FROM repair_tickets t
        JOIN repair_issues ri ON ri.repair_ticket_id = t.id
        LEFT JOIN (${usualHoursSql(minSamples, gapPercent)}) h ON h.entry_id = ri.knowledge_entry_id
        WHERE t.repair_status = 'CLOSED' AND ${inPeriod(Prisma.sql`t.closed_at`, ctx)} AND ${tickets}
        GROUP BY t.id
        HAVING COUNT(*) = COUNT(h.hours)
      ) u ON u.id = p.repair_ticket_id
      WHERE p.seconds > 0
      GROUP BY p.mechanic_id
    ) eff ON eff.mechanic_id = m.id`;
}

function source(ctx: ReportContext): Prisma.Sql {
  const closed = Prisma.sql`a.repair_status = 'CLOSED' AND ${inPeriod(Prisma.sql`a.closed_at`, ctx)}`;
  return Prisma.sql`SELECT x.*,
      ROUND(x."sentBack"::numeric * 100 / NULLIF(x."closed" + x."sentBack", 0), 1)::float8 AS "returnRate",
      ROUND(x."_onTime"::numeric * 100 / NULLIF(x."_onTime" + x."_late", 0), 1)::float8 AS "onTimePercent",
      ROUND((COALESCE(w.seconds, 0) / 3600)::numeric, 2)::float8 AS "loggedHours",
      COALESCE(w.tickets, 0)::int AS "ticketsWorked",
      CASE WHEN w.rated >= ${MIN_RATED_TICKETS}
        THEN ROUND((w.usual_hours * 100 / NULLIF(w.hours, 0))::numeric, 1)::float8 END AS "efficiency",
      CASE WHEN w.rated >= ${MIN_RATED_TICKETS} THEN 'Based on ' || w.rated || ' tickets'
        ELSE 'Not enough past jobs' END AS "efficiencyBasis"
    FROM (
      SELECT m.id::text AS "_id", m.name AS "mechanic", g.name AS "homeGarage",
        COUNT(a.id) FILTER (WHERE a.repair_status = ANY(${OPEN_STATUSES}::"RepairStatus"[]))::int AS "openNow",
        COUNT(a.id) FILTER (WHERE a.repair_status = 'IN_PROGRESS')::int AS "inProgressNow",
        COUNT(a.id) FILTER (WHERE ${closed})::int AS "closed",
        COALESCE((SELECT COUNT(*) FROM audit_logs l
          JOIN (${assignments(ctx)}) s ON s.id = l.repair_ticket_id AND s.mechanic_id = m.id
          WHERE l.action = 'STATUS_CHANGE' AND l.changes @> ${SENT_BACK}::jsonb
            AND ${inPeriod(Prisma.sql`(l.created_at)`, ctx)}), 0)::int AS "sentBack",
        ROUND((AVG(EXTRACT(EPOCH FROM (a.closed_at - a.created_at)) / 86400)
          FILTER (WHERE ${closed}))::numeric, 1)::float8 AS "avgTurnaround",
        COUNT(a.id) FILTER (WHERE ${closed} AND a.closed_at <= a.due_at)::int AS "_onTime",
        COUNT(a.id) FILTER (WHERE ${closed} AND a.closed_at > a.due_at)::int AS "_late"
      FROM mechanics m
      LEFT JOIN garages g ON g.id = m.garage_id
      LEFT JOIN (${assignments(ctx)}) a ON a.mechanic_id = m.id
      WHERE ${roster(ctx)}
      GROUP BY m.id, m.name, g.name
    ) x
    LEFT JOIN (${labour(ctx)}) w ON w.mechanic_id::text = x."_id"`;
}

export const mechanicWorkload: ReportDefinition = {
  key: 'mechanic-workload',
  title: 'Mechanic workload',
  description: 'Who holds what now, and how their closed repairs went.',
  group: 'People',
  dateBasis: 'closed',
  filters: ['period', 'garageId', 'mechanicId'],
  columns: [
    column('mechanic', 'Mechanic', 'text'),
    column('homeGarage', 'Home garage', 'text'),
    column('openNow', 'Open now', 'int'),
    column('inProgressNow', 'In progress now', 'int'),
    column('closed', 'Closed in the period', 'int'),
    column('sentBack', 'Sent back in the period', 'int'),
    column('returnRate', 'Return rate', 'percent'),
    column('avgTurnaround', 'Average turnaround days', 'decimal'),
    column('onTimePercent', 'On time', 'percent'),
    column('loggedHours', 'Logged hours', 'decimal', LABOUR),
    column('ticketsWorked', 'Tickets worked', 'int', LABOUR),
    column('efficiency', 'Efficiency', 'percent', LABOUR),
    column('efficiencyBasis', 'Efficiency basis', 'text', {
      ...LABOUR,
      sortable: false,
    }),
  ],
  defaultSort: { key: 'openNow', dir: 'desc' },
  sorts: {
    mechanic: { column: 'mechanic', cast: 'text' },
    homeGarage: { column: 'homeGarage', cast: 'text' },
    openNow: { column: 'openNow', cast: 'int4' },
    inProgressNow: { column: 'inProgressNow', cast: 'int4' },
    closed: { column: 'closed', cast: 'int4' },
    sentBack: { column: 'sentBack', cast: 'int4' },
    returnRate: { column: 'returnRate', cast: 'float8' },
    avgTurnaround: { column: 'avgTurnaround', cast: 'float8' },
    onTimePercent: { column: 'onTimePercent', cast: 'float8' },
    loggedHours: { column: 'loggedHours', cast: 'float8' },
    ticketsWorked: { column: 'ticketsWorked', cast: 'int4' },
    efficiency: { column: 'efficiency', cast: 'float8' },
  },
  summary: [
    { id: 'closed', label: 'Closed in the period', type: 'int' },
    { id: 'openNow', label: 'Open now', type: 'int' },
    { id: 'mechanics', label: 'Mechanics', type: 'int' },
    {
      id: 'onTimePercent',
      label: 'On time',
      type: 'percent',
      ratio: { count: 'onTime', of: 'dated' },
    },
  ],
  frequencies: ['WEEKLY', 'MONTHLY'],
  extraKeys: ['mechanics.view'],
  source,

  async summarize(tx, ctx) {
    // A ticket two mechanics share counts once in the tiles
    const closed = Prisma.sql`a.repair_status = 'CLOSED' AND ${inPeriod(Prisma.sql`a.closed_at`, ctx)}`;
    const [row] = await tx.$queryRaw<Record<string, number>[]>`
      SELECT (SELECT COUNT(*) FROM mechanics m WHERE ${roster(ctx)})::int AS "mechanics",
        COUNT(DISTINCT a.id) FILTER (WHERE a.repair_status = ANY(${OPEN_STATUSES}::"RepairStatus"[]))::int AS "openNow",
        COUNT(DISTINCT a.id) FILTER (WHERE ${closed})::int AS "closed",
        COUNT(DISTINCT a.id) FILTER (WHERE ${closed} AND a.closed_at <= a.due_at)::int AS "onTime",
        COUNT(DISTINCT a.id) FILTER (WHERE ${closed} AND a.closed_at > a.due_at)::int AS "late"
      FROM (${assignments(ctx)}) a
      JOIN mechanics m ON m.id = a.mechanic_id AND ${roster(ctx)}`;
    return {
      mechanics: row.mechanics,
      openNow: row.openNow,
      closed: row.closed,
      onTime: row.onTime,
      dated: (row.onTime ?? 0) + (row.late ?? 0),
      onTimePercent: onTimePercent(row.onTime ?? 0, row.late ?? 0),
    };
  },
};
