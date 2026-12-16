import { Prisma } from '@prisma/client';
import type { ReportContext, ReportDefinition } from '../report-types';
import { onTimePercent } from '../due-result';
import { hasMissedIssueSql, isRepeatTicketSql } from './issue-outcome-sql';
import {
  allOf,
  column,
  daysBetween,
  dueLabel,
  dueResultSql,
  inPeriod,
  ISSUE_TYPES,
  MECHANICS,
  MONEY,
  SHOP_NAME,
  TICKET_FROM,
  ticketWhere,
} from './ticket-sql';

// Spec 0041, AC-9: CLOSED tickets whose closedAt falls in the period (the monthly report).

function source(ctx: ReportContext): Prisma.Sql {
  const parts = [
    Prisma.sql`t.repair_status = 'CLOSED'`,
    inPeriod(Prisma.sql`t.closed_at`, ctx),
    ...ticketWhere(ctx),
  ];
  if (ctx.filters.dueResult) {
    parts.push(
      Prisma.sql`${dueResultSql(ctx)} = ANY(${ctx.filters.dueResult}::text[])`,
    );
  }
  if (ctx.filters.repeatRepair?.length === 1) {
    const repeat = isRepeatTicketSql(ctx.filters.categoryId);
    parts.push(
      ctx.filters.repeatRepair[0] === 'yes'
        ? repeat
        : Prisma.sql`NOT ${repeat}`,
    );
  }
  if (ctx.filters.fixedFirstTime?.length === 1) {
    const missed = hasMissedIssueSql(ctx.filters.categoryId);
    parts.push(
      ctx.filters.fixedFirstTime[0] === 'no'
        ? missed
        : Prisma.sql`NOT ${missed}`,
    );
  }
  return Prisma.sql`SELECT t.id::text AS "_id", t.id::text AS "_ticket", t.repair_number AS "ticketId",
      v.plate_number AS "plate", g.name AS "garage", ${ISSUE_TYPES} AS "issues",
      COALESCE(${MECHANICS}, ${SHOP_NAME}) AS "mechanics", t.created_at AS "opened", t.closed_at AS "closed",
      ${daysBetween(Prisma.sql`t.created_at`, Prisma.sql`t.closed_at`)} AS "turnaroundDays",
      t.due_at AS "dueDate", ${dueLabel(dueResultSql(ctx))} AS "dueResult",
      t.verified_by_name AS "verifiedBy", t.verified_at AS "verifiedAt",
      t.total_cost::float8 AS "totalCost", ${dueResultSql(ctx)} AS "_due"
    ${TICKET_FROM} WHERE ${allOf(parts)}`;
}

export const completedRepairs: ReportDefinition = {
  key: 'completed-repairs',
  title: 'Completed repairs',
  description: 'Repairs closed in the period, with turnaround and due result.',
  group: 'Repairs',
  dateBasis: 'closed',
  filters: [
    'period',
    'garageId',
    'priority',
    'vehicleId',
    'mechanicId',
    'categoryId',
    'model',
    'sourcing',
    'verifiedBy',
    'dueResult',
    'repeatRepair',
    'fixedFirstTime',
  ],
  dueResults: ['ON_TIME', 'LATE'],
  columns: [
    column('ticketId', 'Ticket ID', 'text'),
    column('plate', 'Plate', 'plate'),
    column('garage', 'Garage', 'text'),
    column('issues', 'Issues', 'text', { sortable: false }),
    // A repair done at an outside shop has no mechanics, so it names the shop
    column('mechanics', 'Mechanics or shop', 'text', { sortable: false }),
    column('opened', 'Opened', 'datetime'),
    column('closed', 'Closed', 'datetime'),
    column('turnaroundDays', 'Turnaround days', 'decimal'),
    column('dueDate', 'Due date', 'datetime'),
    column('dueResult', 'Due result', 'text'),
    column('verifiedBy', 'Verified by', 'text'),
    column('verifiedAt', 'Verified at', 'datetime'),
    column('totalCost', 'Total cost', 'peso', MONEY),
  ],
  defaultSort: { key: 'closed', dir: 'desc' },
  sorts: {
    ticketId: { column: 'ticketId', cast: 'text' },
    plate: { column: 'plate', cast: 'text' },
    garage: { column: 'garage', cast: 'text' },
    opened: { column: 'opened', cast: 'timestamptz' },
    closed: { column: 'closed', cast: 'timestamptz' },
    turnaroundDays: { column: 'turnaroundDays', cast: 'float8' },
    dueDate: { column: 'dueDate', cast: 'timestamptz' },
    dueResult: { column: 'dueResult', cast: 'text' },
    verifiedBy: { column: 'verifiedBy', cast: 'text' },
    verifiedAt: { column: 'verifiedAt', cast: 'timestamptz' },
    totalCost: { column: 'totalCost', cast: 'float8' },
  },
  summary: [
    {
      id: 'onTimePercent',
      label: 'Closed on time',
      type: 'percent',
      ratio: { count: 'onTime', of: 'dated' },
    },
    { id: 'closed', label: 'Repairs closed', type: 'int' },
    {
      id: 'late',
      label: 'Late',
      type: 'int',
      drill: { filter: 'dueResult', value: 'LATE' },
    },
    { id: 'avgTurnaround', label: 'Average turnaround days', type: 'decimal' },
    { id: 'totalCost', label: 'Total cost', type: 'peso', ...MONEY },
  ],
  frequencies: ['WEEKLY', 'MONTHLY'],
  extraKeys: [],
  issuesSheet: true,
  source,

  async summarize(tx, ctx) {
    const [row] = await tx.$queryRaw<Record<string, number | null>[]>`
      SELECT COUNT(*)::int AS "closed",
        COUNT(*) FILTER (WHERE r."_due" = 'ON_TIME')::int AS "onTime",
        COUNT(*) FILTER (WHERE r."_due" = 'LATE')::int AS "late",
        ROUND(AVG(r."turnaroundDays")::numeric, 1)::float8 AS "avgTurnaround",
        COALESCE(SUM(r."totalCost"), 0)::float8 AS "totalCost"
      FROM (${source(ctx)}) r`;
    return {
      closed: row.closed,
      late: row.late,
      onTime: row.onTime,
      // Repairs with no due date are neither on time nor late
      dated: (row.onTime ?? 0) + (row.late ?? 0),
      onTimePercent: onTimePercent(row.onTime ?? 0, row.late ?? 0),
      avgTurnaround: row.avgTurnaround,
      totalCost: row.totalCost,
    };
  },
};
