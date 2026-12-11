import { Prisma } from '@prisma/client';
import { OPEN_STATUSES } from '../../vrms/ticket-statuses';
import type { ReportContext, ReportDefinition } from '../report-types';
import {
  allOf,
  column,
  daysBetween,
  DUE_SOURCE,
  LATE_FROM,
  MECHANICS,
  PRIORITY_RANK,
  SHOP_NAME,
  TICKET_FROM,
  ticketWhere,
} from './ticket-sql';

// Spec 0041, AC-8 (FR-002): a snapshot of open tickets whose due date is before now. Spec 0049,
// AC-14: an On hold ticket counts from its open hold's expected date instead (LATE_FROM).

function source(ctx: ReportContext): Prisma.Sql {
  const where = allOf([
    Prisma.sql`t.repair_status = ANY(${OPEN_STATUSES}::"RepairStatus"[])`,
    Prisma.sql`${LATE_FROM} < ${ctx.now}::timestamptz`,
    ...ticketWhere(ctx),
  ]);
  return Prisma.sql`SELECT t.id::text AS "_id", t.id::text AS "_ticket", v.plate_number AS "plate",
      t.repair_number AS "ticketId", g.name AS "garage", t.repair_status::text AS "status",
      t.priority::text AS "priority", ${PRIORITY_RANK} AS "_priority",
      ${MECHANICS} AS "mechanics", ${LATE_FROM} AS "dueDate",
      ${daysBetween(LATE_FROM, Prisma.sql`${ctx.now}::timestamptz`)} AS "daysOverdue",
      EXTRACT(EPOCH FROM (${ctx.now}::timestamptz - ${LATE_FROM}))::float8 AS "_overdue",
      ${DUE_SOURCE} AS "dueSource", ${SHOP_NAME} AS "outsideShop"
    ${TICKET_FROM} WHERE ${where}`;
}

export const overdueTickets: ReportDefinition = {
  key: 'overdue-tickets',
  title: 'Overdue tickets',
  description: 'Open tickets whose due date has passed, most overdue first.',
  group: 'Daily operations',
  dateBasis: 'none',
  filters: [
    'garageId',
    'status',
    'priority',
    'mechanicId',
    'sourcing',
    'categoryId',
  ],
  columns: [
    column('plate', 'Plate', 'plate'),
    column('ticketId', 'Ticket ID', 'text'),
    column('garage', 'Garage', 'text'),
    column('status', 'Status', 'status'),
    column('priority', 'Priority', 'priority'),
    column('mechanics', 'Mechanics', 'text', { sortable: false }),
    column('dueDate', 'Due date', 'datetime'),
    column('daysOverdue', 'Days overdue', 'decimal'),
    column('dueSource', 'Due source', 'text', { sortable: false }),
    column('outsideShop', 'Outside shop', 'text', { sortable: false }),
  ],
  defaultSort: { key: 'daysOverdue', dir: 'desc' },
  sorts: {
    plate: { column: 'plate', cast: 'text' },
    ticketId: { column: 'ticketId', cast: 'text' },
    garage: { column: 'garage', cast: 'text' },
    status: { column: 'status', cast: 'text' },
    priority: { column: '_priority', cast: 'int4' },
    dueDate: { column: 'dueDate', cast: 'timestamptz' },
    daysOverdue: { column: '_overdue', cast: 'float8' },
  },
  summary: [
    { id: 'overdue', label: 'Overdue tickets', type: 'int' },
    { id: 'oldestDays', label: 'Oldest (days)', type: 'decimal' },
    {
      id: 'criticalOrHigh',
      label: 'Critical or High',
      type: 'int',
      drill: { filter: 'priority', value: 'CRITICAL,HIGH' },
    },
    { id: 'avgDaysOverdue', label: 'Average days overdue', type: 'decimal' },
  ],
  // A snapshot: weekly and monthly send the list as of that morning (QA, Samuel)
  frequencies: ['DAILY', 'WEEKLY', 'MONTHLY'],
  extraKeys: [],
  source,

  async summarize(tx, ctx) {
    const [row] = await tx.$queryRaw<Record<string, number | null>[]>`
      SELECT COUNT(*)::int AS "overdue",
        ROUND(AVG(r."daysOverdue")::numeric, 1)::float8 AS "avgDaysOverdue",
        MAX(r."daysOverdue") AS "oldestDays",
        COUNT(*) FILTER (WHERE r."_priority" >= 3)::int AS "criticalOrHigh"
      FROM (${source(ctx)}) r`;
    return row;
  },
};
