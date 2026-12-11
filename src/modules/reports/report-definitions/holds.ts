import { Prisma } from '@prisma/client';
import type {
  ReportBreakdown,
  ReportContext,
  ReportDefinition,
} from '../report-types';
import {
  allOf,
  column,
  holdMinutes,
  inPeriod,
  TICKET_FROM,
  ticketWhere,
} from './ticket-sql';

// Spec 0049, AC-24: one row per hold placed in the period (on its start), its time on hold (an
// open one counted to now), whether it ran past its expected date, and a breakdown by reason.

const LATE = (ctx: ReportContext) =>
  Prisma.sql`COALESCE(h.ended_at, ${ctx.now}::timestamptz) > h.expected_at`;

const PARTS = Prisma.sql`(SELECT string_agg(p.name || CASE WHEN p.quantity > 1
    THEN ' x' || p.quantity ELSE '' END, ', ' ORDER BY p.name)
  FROM ticket_hold_parts p WHERE p.hold_id = h.id)`;

const DECISION = Prisma.sql`CASE h.decision WHEN 'PENDING' THEN 'To confirm'
  WHEN 'CONFIRMED' THEN 'Confirmed' WHEN 'REJECTED' THEN 'Rejected' END`;

const END_CAUSE = Prisma.sql`CASE h.end_cause WHEN 'RESUMED' THEN 'Resumed'
  WHEN 'REJECTED' THEN 'Rejected' WHEN 'OUTSOURCED' THEN 'Outsourced'
  WHEN 'CANCELLED' THEN 'Cancelled' WHEN 'OVERRIDE' THEN 'Override' END`;

function source(ctx: ReportContext): Prisma.Sql {
  // The reason and decision filters are the hold's own; the rest are the ticket's
  const { reasonId, decision, ...filters } = ctx.filters;
  const parts = [
    inPeriod(Prisma.sql`h.started_at`, ctx),
    ...ticketWhere({ ...ctx, filters }),
  ];
  if (reasonId) {
    parts.push(Prisma.sql`h.reason_id = ANY(${reasonId}::uuid[])`);
  }
  if (decision) {
    parts.push(Prisma.sql`h.decision::text = ANY(${decision}::text[])`);
  }
  return Prisma.sql`SELECT h.id::text AS "_id", t.id::text AS "_ticket",
      t.repair_number AS "ticketId", v.plate_number AS "plate", g.name AS "garage",
      h.reason_name AS "reason", ${PARTS} AS "parts", h.requested_by_name AS "placedBy",
      h.started_at AS "started", h.ended_at AS "ended",
      ${holdMinutes(ctx)}::int AS "timeOnHold", h.expected_at AS "expected",
      ${DECISION} AS "decision", ${END_CAUSE} AS "endCause",
      CASE WHEN ${LATE(ctx)} THEN 'Yes' ELSE 'No' END AS "late",
      (${LATE(ctx)}) AS "_late"
    ${TICKET_FROM}
    JOIN ticket_holds h ON h.repair_ticket_id = t.id
    WHERE ${allOf(parts)}`;
}

export const holdsReport: ReportDefinition = {
  key: 'holds',
  title: 'Holds',
  description:
    'Every hold placed in the period: why, for how long, and whether it ran late.',
  group: 'Repairs',
  dateBasis: 'started',
  filters: ['period', 'garageId', 'reasonId', 'decision'],
  columns: [
    column('ticketId', 'Ticket ID', 'text'),
    column('plate', 'Plate', 'plate'),
    column('garage', 'Garage', 'text'),
    column('reason', 'Reason', 'text'),
    column('parts', 'Parts', 'text', { sortable: false }),
    column('placedBy', 'Placed by', 'text'),
    column('started', 'Started', 'datetime'),
    column('ended', 'Ended', 'datetime'),
    column('timeOnHold', 'Time on hold', 'duration'),
    column('expected', 'Expected', 'datetime'),
    column('decision', 'Decision', 'text'),
    column('endCause', 'End cause', 'text'),
    column('late', 'Late', 'text'),
  ],
  defaultSort: { key: 'started', dir: 'desc' },
  sorts: {
    ticketId: { column: 'ticketId', cast: 'text' },
    plate: { column: 'plate', cast: 'text' },
    garage: { column: 'garage', cast: 'text' },
    reason: { column: 'reason', cast: 'text' },
    placedBy: { column: 'placedBy', cast: 'text' },
    started: { column: 'started', cast: 'timestamptz' },
    ended: { column: 'ended', cast: 'timestamptz' },
    timeOnHold: { column: 'timeOnHold', cast: 'int4' },
    expected: { column: 'expected', cast: 'timestamptz' },
    decision: { column: 'decision', cast: 'text' },
    endCause: { column: 'endCause', cast: 'text' },
    late: { column: 'late', cast: 'text' },
  },
  summary: [
    { id: 'holds', label: 'Holds', type: 'int' },
    { id: 'totalTime', label: 'Total time on hold', type: 'duration' },
    {
      id: 'lateShare',
      label: 'Past their expected date',
      type: 'percent',
      ratio: { count: 'late', of: 'holds' },
    },
    { id: 'topReason', label: 'Top reason', type: 'text' },
  ],
  frequencies: ['WEEKLY', 'MONTHLY'],
  extraKeys: [],
  source,

  async summarize(tx, ctx) {
    const [row] = await tx.$queryRaw<Record<string, number | string | null>[]>`
      SELECT COUNT(*)::int AS "holds",
        COALESCE(SUM(r."timeOnHold"), 0)::int AS "totalTime",
        COUNT(*) FILTER (WHERE r."_late")::int AS "late",
        CASE WHEN COUNT(*) = 0 THEN NULL ELSE
          ROUND(100.0 * COUNT(*) FILTER (WHERE r."_late") / COUNT(*), 1)::float8 END AS "lateShare",
        (SELECT r2."reason" FROM (${source(ctx)}) r2 GROUP BY r2."reason"
          ORDER BY SUM(r2."timeOnHold") DESC, r2."reason" LIMIT 1) AS "topReason"
      FROM (${source(ctx)}) r`;
    return row;
  },

  async breakdown(tx, ctx): Promise<ReportBreakdown> {
    const rows = await tx.$queryRaw<Record<string, number | string | null>[]>`
      SELECT r."reason" AS "reason", COUNT(*)::int AS "holds",
        SUM(r."timeOnHold")::int AS "totalTime",
        ROUND(AVG(r."timeOnHold"))::int AS "avgTime",
        ROUND(100.0 * COUNT(*) FILTER (WHERE r."_late") / COUNT(*), 1)::float8 AS "lateShare"
      FROM (${source(ctx)}) r
      GROUP BY r."reason"
      ORDER BY SUM(r."timeOnHold") DESC, r."reason"`;
    return {
      title: 'Time on hold by reason',
      columns: [
        { id: 'reason', label: 'Reason', type: 'text' },
        { id: 'holds', label: 'Holds', type: 'int' },
        { id: 'totalTime', label: 'Total time on hold', type: 'duration' },
        { id: 'avgTime', label: 'Average time on hold', type: 'duration' },
        { id: 'lateShare', label: 'Past their expected date', type: 'percent' },
      ],
      rows,
    };
  },
};
