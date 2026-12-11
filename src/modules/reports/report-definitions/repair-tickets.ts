import { Prisma } from '@prisma/client';
import { OPEN_STATUSES } from '../../vrms/ticket-statuses';
import type { ReportContext, ReportDefinition } from '../report-types';
import { isRepeatTicketSql } from './issue-outcome-sql';
import {
  allOf,
  column,
  daysBetween,
  DUE_SOURCE,
  dueLabel,
  dueResultSql,
  inPeriod,
  ISSUE_TYPES,
  MAIN_ISSUE,
  MAKE_MODEL,
  MECHANICS,
  MONEY,
  OPTIONAL,
  OUTSIDE_MONEY,
  PRIORITY_RANK,
  SHOP_NAME,
  TICKET_FROM,
  TICKET_HOLD_COUNT,
  ticketHoldMinutes,
  ticketWhere,
} from './ticket-sql';

// Spec 0041, AC-6: every ticket matching the filters; "Date by" picks the period's date.

const DATE_BY = {
  created: Prisma.sql`t.created_at`,
  closed: Prisma.sql`t.closed_at`,
  due: Prisma.sql`t.due_at`,
};

function source(ctx: ReportContext): Prisma.Sql {
  const parts = [inPeriod(DATE_BY[ctx.dateBy], ctx), ...ticketWhere(ctx)];
  if (ctx.filters.dueResult) {
    parts.push(
      Prisma.sql`${dueResultSql(ctx)} = ANY(${ctx.filters.dueResult}::text[])`,
    );
  }
  const end = Prisma.sql`COALESCE(t.closed_at, ${ctx.now}::timestamptz)`;
  return Prisma.sql`SELECT t.id::text AS "_id", t.id::text AS "_ticket", t.repair_number AS "ticketId",
      v.plate_number AS "plate", ${MAKE_MODEL} AS "makeModel", g.name AS "garage",
      t.repair_status::text AS "status", t.priority::text AS "priority",
      ${PRIORITY_RANK} AS "_priority", ${MAIN_ISSUE} AS "mainIssue",
      ${ISSUE_TYPES} AS "issueTypes", ${MECHANICS} AS "mechanics",
      COALESCE(${SHOP_NAME}, 'In house') AS "sourcing", t.created_at AS "created",
      t.due_at AS "dueDate", t.closed_at AS "closed",
      ${daysBetween(Prisma.sql`t.created_at`, end)} AS "daysOpen",
      ${dueLabel(dueResultSql(ctx))} AS "dueResult",
      t.verified_by_name AS "verifiedBy", t.verified_at AS "verifiedAt",
      t.parts_cost::float8 AS "parts", t.labor_cost::float8 AS "labour",
      t.outsourced_cost::float8 AS "shopCost", t.total_cost::float8 AS "total",
      d.name AS "driver", t.corporation AS "corporation",
      CASE t.account_type WHEN 'ONLINE' THEN 'Online' WHEN 'CORPORATE' THEN 'Corporate' END AS "accountType",
      t.odometer AS "odometer", t.reported_by_name AS "reportedBy",
      CASE WHEN ${isRepeatTicketSql(ctx.filters.categoryId)} THEN 'Yes' ELSE 'No' END AS "repeatRepair",
      ${DUE_SOURCE} AS "dueSource", t.last_activity_at AS "lastActivity",
      t.cancellation_reason AS "cancellationReason",
      ${ticketHoldMinutes(ctx)} AS "timeOnHold", ${TICKET_HOLD_COUNT} AS "holdCount"
    ${TICKET_FROM}
    LEFT JOIN drivers d ON d.id = t.driver_id
    WHERE ${allOf(parts)}`;
}

export const repairTickets: ReportDefinition = {
  key: 'repair-tickets',
  title: 'Repair tickets',
  description: 'Every ticket matching your filters, open or finished.',
  group: 'Repairs',
  dateBasis: 'created',
  filters: [
    'period',
    'dateBy',
    'garageId',
    'status',
    'priority',
    'vehicleId',
    'mechanicId',
    'categoryId',
    'sourcing',
    'shopId',
    'verifiedBy',
    'dueResult',
  ],
  dueResults: [
    'ON_TIME',
    'LATE',
    'OVERDUE',
    'DUE_SOON',
    'ON_TRACK',
    'NO_DUE_DATE',
  ],
  columns: [
    column('ticketId', 'Ticket ID', 'text'),
    column('plate', 'Plate', 'plate'),
    column('makeModel', 'Make and model', 'text'),
    column('garage', 'Garage', 'text'),
    column('status', 'Status', 'status'),
    column('priority', 'Priority', 'priority'),
    column('mainIssue', 'Main issue', 'text', { sortable: false }),
    column('issueTypes', 'Issue types', 'text', { sortable: false }),
    column('mechanics', 'Mechanics', 'text', { sortable: false }),
    column('sourcing', 'In house or outsourced', 'text'),
    column('created', 'Created', 'datetime'),
    column('dueDate', 'Due date', 'datetime'),
    column('closed', 'Closed', 'datetime'),
    column('daysOpen', 'Days open', 'decimal'),
    column('dueResult', 'Due result', 'text'),
    column('verifiedBy', 'Verified by', 'text'),
    column('verifiedAt', 'Verified at', 'datetime'),
    column('parts', 'Parts', 'peso', MONEY),
    column('labour', 'Labour', 'peso', MONEY),
    column('shopCost', 'Outside shop', 'peso', OUTSIDE_MONEY),
    column('total', 'Total', 'peso', MONEY),
    column('driver', 'Driver', 'text', OPTIONAL),
    column('corporation', 'Corporation', 'text', OPTIONAL),
    column('accountType', 'Account type', 'text', OPTIONAL),
    column('odometer', 'Odometer', 'int', OPTIONAL),
    column('reportedBy', 'Reported by', 'text', OPTIONAL),
    column('repeatRepair', 'Comeback', 'text', OPTIONAL),
    column('dueSource', 'Due source', 'text', OPTIONAL),
    column('lastActivity', 'Last activity', 'datetime', OPTIONAL),
    column('cancellationReason', 'Cancellation reason', 'text', {
      ...OPTIONAL,
      sortable: false,
    }),
    // Spec 0049, AC-24: holds not rejected, an open one counted to now
    column('timeOnHold', 'Time on hold', 'duration', OPTIONAL),
    column('holdCount', 'Holds', 'int', OPTIONAL),
  ],
  defaultSort: { key: 'created', dir: 'desc' },
  sorts: {
    ticketId: { column: 'ticketId', cast: 'text' },
    plate: { column: 'plate', cast: 'text' },
    makeModel: { column: 'makeModel', cast: 'text' },
    garage: { column: 'garage', cast: 'text' },
    status: { column: 'status', cast: 'text' },
    priority: { column: '_priority', cast: 'int4' },
    sourcing: { column: 'sourcing', cast: 'text' },
    created: { column: 'created', cast: 'timestamptz' },
    dueDate: { column: 'dueDate', cast: 'timestamptz' },
    closed: { column: 'closed', cast: 'timestamptz' },
    daysOpen: { column: 'daysOpen', cast: 'float8' },
    dueResult: { column: 'dueResult', cast: 'text' },
    verifiedBy: { column: 'verifiedBy', cast: 'text' },
    verifiedAt: { column: 'verifiedAt', cast: 'timestamptz' },
    parts: { column: 'parts', cast: 'float8' },
    labour: { column: 'labour', cast: 'float8' },
    shopCost: { column: 'shopCost', cast: 'float8' },
    total: { column: 'total', cast: 'float8' },
    driver: { column: 'driver', cast: 'text' },
    corporation: { column: 'corporation', cast: 'text' },
    accountType: { column: 'accountType', cast: 'text' },
    odometer: { column: 'odometer', cast: 'int4' },
    reportedBy: { column: 'reportedBy', cast: 'text' },
    repeatRepair: { column: 'repeatRepair', cast: 'text' },
    dueSource: { column: 'dueSource', cast: 'text' },
    lastActivity: { column: 'lastActivity', cast: 'timestamptz' },
    timeOnHold: { column: 'timeOnHold', cast: 'int4' },
    holdCount: { column: 'holdCount', cast: 'int4' },
  },
  summary: [
    { id: 'tickets', label: 'Tickets', type: 'int' },
    { id: 'open', label: 'Open', type: 'int' },
    { id: 'closed', label: 'Closed', type: 'int' },
    { id: 'totalCost', label: 'Total cost', type: 'peso', ...MONEY },
  ],
  frequencies: ['WEEKLY', 'MONTHLY'],
  extraKeys: [],
  issuesSheet: true,
  source,

  async summarize(tx, ctx) {
    const [row] = await tx.$queryRaw<Record<string, number | null>[]>`
      SELECT COUNT(*)::int AS "tickets",
        COUNT(*) FILTER (WHERE r."status" = ANY(${OPEN_STATUSES.map(String)}::text[]))::int AS "open",
        COUNT(*) FILTER (WHERE r."status" = 'CLOSED')::int AS "closed",
        COALESCE(SUM(r."total") FILTER (WHERE r."status" <> 'CANCELLED'), 0)::float8 AS "totalCost"
      FROM (${source(ctx)}) r`;
    return row;
  },
};
