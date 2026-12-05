import { Prisma } from '@prisma/client';
import type { ReportContext, ReportDefinition } from '../report-types';
import {
  allOf,
  column,
  inPeriod,
  MONEY,
  OUTSIDE_MONEY,
  TICKET_FROM,
  ticketWhere,
} from './ticket-sql';

// Spec 0041, AC-10 (FR-004): CLOSED tickets grouped by month or year of closedAt (Manila). The
// change compares with the calendar period before, read from the database even when the filter
// period does not reach back that far.

function grouped(ctx: ReportContext, when: Prisma.Sql): Prisma.Sql {
  // Fixed words from the checked option, never from the request text
  const unit = Prisma.raw(ctx.group === 'year' ? `'year'` : `'month'`);
  return Prisma.sql`SELECT date_trunc(${unit}, t.closed_at AT TIME ZONE 'Asia/Manila') AS bucket,
      COUNT(*)::int AS tickets,
      COALESCE(SUM(t.parts_cost), 0) AS parts,
      COALESCE(SUM(t.labor_cost), 0) AS labour,
      COALESCE(SUM(t.outsourced_cost), 0) AS shop,
      COALESCE(SUM(t.total_cost), 0) AS total
    ${TICKET_FROM}
    WHERE ${allOf([Prisma.sql`t.repair_status = 'CLOSED'`, when, ...ticketWhere(ctx)])}
    GROUP BY 1`;
}

function source(ctx: ReportContext): Prisma.Sql {
  const year = ctx.group === 'year';
  const label = Prisma.raw(year ? `'YYYY'` : `'Mon YYYY'`);
  const step = Prisma.raw(year ? `interval '1 year'` : `interval '1 month'`);
  const upTo = ctx.period
    ? Prisma.sql`t.closed_at < ${ctx.period.to}::timestamptz`
    : Prisma.sql`TRUE`;
  return Prisma.sql`SELECT to_char(c.bucket, 'YYYY-MM-DD') AS "_id",
      to_char(c.bucket, 'YYYY-MM-DD') AS "_bucket",
      to_char(c.bucket, ${label}) AS "period", c.tickets AS "tickets",
      c.parts::float8 AS "parts", c.labour::float8 AS "labour",
      c.shop::float8 AS "shopCost", c.total::float8 AS "total",
      ROUND(c.total / c.tickets, 2)::float8 AS "average",
      ROUND((c.total - p.total) / NULLIF(p.total, 0) * 100, 1)::float8 AS "change"
    FROM (${grouped(ctx, inPeriod(Prisma.sql`t.closed_at`, ctx))}) c
    LEFT JOIN (${grouped(ctx, upTo)}) p ON p.bucket = c.bucket - ${step}`;
}

async function sums(
  tx: Prisma.TransactionClient,
  ctx: ReportContext,
): Promise<Record<string, number>> {
  const [row] = await tx.$queryRaw<Record<string, number>[]>`
    SELECT COALESCE(SUM(r."tickets"), 0)::int AS "tickets",
      COALESCE(SUM(r."parts"), 0)::float8 AS "parts",
      COALESCE(SUM(r."labour"), 0)::float8 AS "labour",
      COALESCE(SUM(r."shopCost"), 0)::float8 AS "shopCost",
      COALESCE(SUM(r."total"), 0)::float8 AS "total"
    FROM (${source(ctx)}) r`;
  return row;
}

const ratio = (part: number, whole: number, scale: number) =>
  whole ? Math.round((part / whole) * scale * 100) / 100 : null;

export const repairCosts: ReportDefinition = {
  key: 'repair-costs',
  title: 'Repair costs',
  description: 'What closed repairs cost, by month or year.',
  group: 'Costs',
  dateBasis: 'closed',
  filters: [
    'period',
    'group',
    'garageId',
    'priority',
    'categoryId',
    'sourcing',
  ],
  columns: [
    column('period', 'Period', 'text'),
    column('tickets', 'Tickets closed', 'int'),
    column('parts', 'Parts', 'peso', MONEY),
    column('labour', 'Labour', 'peso', MONEY),
    column('shopCost', 'Outside shop', 'peso', OUTSIDE_MONEY),
    column('total', 'Total', 'peso', MONEY),
    column('average', 'Average per ticket', 'peso', MONEY),
    column('change', 'Change', 'percent', MONEY),
  ],
  defaultSort: { key: 'period', dir: 'asc' },
  sorts: {
    period: { column: '_bucket', cast: 'text' },
    tickets: { column: 'tickets', cast: 'int4' },
    parts: { column: 'parts', cast: 'float8' },
    labour: { column: 'labour', cast: 'float8' },
    shopCost: { column: 'shopCost', cast: 'float8' },
    total: { column: 'total', cast: 'float8' },
    average: { column: 'average', cast: 'float8' },
    change: { column: 'change', cast: 'float8' },
  },
  summary: [
    { id: 'tickets', label: 'Tickets closed', type: 'int' },
    { id: 'totalSpend', label: 'Total spend', type: 'peso', ...MONEY },
    { id: 'average', label: 'Average per ticket', type: 'peso', ...MONEY },
    {
      id: 'shopShare',
      label: 'Outside shop share',
      type: 'percent',
      ...OUTSIDE_MONEY,
    },
  ],
  frequencies: ['MONTHLY', 'YEARLY'],
  extraKeys: ['ticket.costs.view'],
  source,

  async summarize(tx, ctx) {
    const s = await sums(tx, ctx);
    return {
      tickets: s.tickets,
      totalSpend: s.total,
      average: ratio(s.total, s.tickets, 1),
      shopShare: ratio(s.shopCost, s.total, 100),
    };
  },

  async totals(tx, ctx) {
    const s = await sums(tx, ctx);
    return {
      period: 'Total',
      tickets: s.tickets,
      parts: s.parts,
      labour: s.labour,
      shopCost: s.shopCost,
      total: s.total,
      average: ratio(s.total, s.tickets, 1),
      change: null,
    };
  },
};
