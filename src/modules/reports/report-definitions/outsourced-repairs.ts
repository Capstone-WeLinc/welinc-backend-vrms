import { Prisma } from '@prisma/client';
import type { ReportContext, ReportDefinition } from '../report-types';
import {
  allOf,
  column,
  daysBetween,
  inPeriod,
  OUTSIDE_MONEY,
  TICKET_FROM,
  ticketWhere,
} from './ticket-sql';

// Spec 0041, AC-13: one row per outside shop job sent in the period. Job money needs
// ticket.outsource.costs too. A job brought back or cancelled without a return has no result.

const RESULT = Prisma.sql`CASE
  WHEN j.returned_at IS NOT NULL THEN
    CASE WHEN j.returned_at <= j.expected_at THEN 'ON_TIME' ELSE 'LATE' END
  WHEN j.state = 'AT_SHOP' THEN 'AT_SHOP' END`;

function source(ctx: ReportContext): Prisma.Sql {
  // The shop filter is the job's own shop, not any job of the ticket
  const { shopId, dueResult, reasonId, ...filters } = ctx.filters;
  const parts = [
    inPeriod(Prisma.sql`j.sent_at`, ctx),
    ...ticketWhere({ ...ctx, filters }),
  ];
  if (shopId) {
    parts.push(Prisma.sql`j.vmms_provider_id = ANY(${shopId}::uuid[])`);
  }
  if (reasonId) {
    parts.push(Prisma.sql`j.reason_id = ANY(${reasonId}::uuid[])`);
  }
  if (dueResult) {
    parts.push(Prisma.sql`${RESULT} = ANY(${dueResult}::text[])`);
  }
  const end = Prisma.sql`COALESCE(j.returned_at, j.ended_at, ${ctx.now}::timestamptz)`;
  return Prisma.sql`SELECT j.id::text AS "_id", t.id::text AS "_ticket",
      t.repair_number || '-S' || j.sequence AS "jobOrder", t.repair_number AS "ticketId",
      v.plate_number AS "plate", j.shop_name AS "shop", j.reason_name AS "reason",
      j.sent_at AS "sent", j.expected_at AS "expected", j.returned_at AS "returned",
      ${daysBetween(Prisma.sql`j.sent_at`, end)} AS "daysAtShop",
      CASE ${RESULT} WHEN 'ON_TIME' THEN 'On time' WHEN 'LATE' THEN 'Late'
        WHEN 'AT_SHOP' THEN 'At shop' END AS "dueResult",
      j.authorized_amount::float8 AS "authorized", j.final_cost::float8 AS "finalCost",
      (j.final_cost - j.authorized_amount)::float8 AS "overBy",
      j.approved_by_name AS "approvedBy", ${RESULT} AS "_result"
    ${TICKET_FROM}
    JOIN outsourced_jobs j ON j.repair_ticket_id = t.id
    WHERE ${allOf(parts)}`;
}

export const outsourcedRepairs: ReportDefinition = {
  key: 'outsourced-repairs',
  title: 'Outsourced repairs',
  description: 'Every outside shop job, its return and its cost.',
  group: 'Costs',
  dateBasis: 'sent',
  filters: ['period', 'garageId', 'shopId', 'reasonId', 'dueResult'],
  dueResults: ['ON_TIME', 'LATE', 'AT_SHOP'],
  columns: [
    column('jobOrder', 'Job order', 'text'),
    column('ticketId', 'Ticket ID', 'text'),
    column('plate', 'Plate', 'plate'),
    column('shop', 'Shop', 'text'),
    column('reason', 'Reason', 'text'),
    column('sent', 'Sent', 'datetime'),
    column('expected', 'Expected', 'datetime'),
    column('returned', 'Returned', 'datetime'),
    column('daysAtShop', 'Days at the shop', 'decimal'),
    column('dueResult', 'Due result', 'text'),
    column('authorized', 'Authorized', 'peso', OUTSIDE_MONEY),
    column('finalCost', 'Final cost', 'peso', OUTSIDE_MONEY),
    column('overBy', 'Over by', 'peso', OUTSIDE_MONEY),
    column('approvedBy', 'Approved by', 'text'),
  ],
  defaultSort: { key: 'sent', dir: 'desc' },
  sorts: {
    jobOrder: { column: 'jobOrder', cast: 'text' },
    ticketId: { column: 'ticketId', cast: 'text' },
    plate: { column: 'plate', cast: 'text' },
    shop: { column: 'shop', cast: 'text' },
    reason: { column: 'reason', cast: 'text' },
    sent: { column: 'sent', cast: 'timestamptz' },
    expected: { column: 'expected', cast: 'timestamptz' },
    returned: { column: 'returned', cast: 'timestamptz' },
    daysAtShop: { column: 'daysAtShop', cast: 'float8' },
    dueResult: { column: 'dueResult', cast: 'text' },
    authorized: { column: 'authorized', cast: 'float8' },
    finalCost: { column: 'finalCost', cast: 'float8' },
    overBy: { column: 'overBy', cast: 'float8' },
    approvedBy: { column: 'approvedBy', cast: 'text' },
  },
  summary: [
    { id: 'jobs', label: 'Job orders', type: 'int' },
    {
      id: 'late',
      label: 'Late returns',
      type: 'int',
      drill: { filter: 'dueResult', value: 'LATE' },
    },
    { id: 'avgDays', label: 'Average days at the shop', type: 'decimal' },
    {
      id: 'finalTotal',
      label: 'Final cost total',
      type: 'peso',
      ...OUTSIDE_MONEY,
    },
  ],
  frequencies: ['WEEKLY', 'MONTHLY'],
  extraKeys: [],
  source,

  async summarize(tx, ctx) {
    const [row] = await tx.$queryRaw<Record<string, number | null>[]>`
      SELECT COUNT(*)::int AS "jobs",
        ROUND(AVG(r."daysAtShop")::numeric, 1)::float8 AS "avgDays",
        COUNT(*) FILTER (WHERE r."_result" = 'LATE')::int AS "late",
        COALESCE(SUM(r."finalCost"), 0)::float8 AS "finalTotal"
      FROM (${source(ctx)}) r`;
    return row;
  },
};
