import { Prisma } from '@prisma/client';
import { OPEN_STATUSES } from '../../vrms/ticket-statuses';
import type { ReportContext, ReportDefinition } from '../report-types';
import {
  allOf,
  column,
  daysBetween,
  dueLabel,
  dueResultSql,
  MECHANICS,
  PRIORITY_RANK,
  TICKET_FROM,
  ticketWhere,
} from './ticket-sql';

// Spec 0041, AC-7 (FR-001): a snapshot of every ticket in an open status right now.

function source(ctx: ReportContext): Prisma.Sql {
  const parts = [
    Prisma.sql`t.repair_status = ANY(${OPEN_STATUSES}::"RepairStatus"[])`,
    ...ticketWhere(ctx),
  ];
  if (ctx.filters.dueResult) {
    parts.push(
      Prisma.sql`${dueResultSql(ctx)} = ANY(${ctx.filters.dueResult}::text[])`,
    );
  }
  return Prisma.sql`SELECT t.id::text AS "_id", t.id::text AS "_ticket", v.plate_number AS "plate",
      t.repair_number AS "ticketId", g.name AS "garage", t.repair_status::text AS "status",
      t.priority::text AS "priority", ${PRIORITY_RANK} AS "_priority",
      ${MECHANICS} AS "mechanics",
      ${daysBetween(Prisma.sql`t.created_at`, Prisma.sql`${ctx.now}::timestamptz`)} AS "daysInShop",
      t.due_at AS "dueDate", ${dueLabel(dueResultSql(ctx))} AS "dueState",
      t.last_activity_at AS "lastActivity", t.vehicle_id::text AS "_vehicle",
      ${dueResultSql(ctx)} AS "_due",
      EXISTS (SELECT 1 FROM outsourced_jobs j
        WHERE j.repair_ticket_id = t.id AND j.state = 'AT_SHOP') AS "_atShop"
    ${TICKET_FROM} WHERE ${allOf(parts)}`;
}

export const activeRepairs: ReportDefinition = {
  key: 'active-repairs',
  title: 'Active repairs',
  description: 'Every truck in the shop right now.',
  group: 'Daily operations',
  dateBasis: 'none',
  filters: [
    'garageId',
    'status',
    'priority',
    'mechanicId',
    'sourcing',
    'dueResult',
  ],
  dueResults: ['OVERDUE', 'DUE_SOON', 'ON_TRACK'],
  columns: [
    column('plate', 'Plate', 'plate'),
    column('ticketId', 'Ticket ID', 'text'),
    column('garage', 'Garage', 'text'),
    column('status', 'Status', 'status'),
    column('priority', 'Priority', 'priority'),
    column('mechanics', 'Mechanics', 'text', { sortable: false }),
    column('daysInShop', 'Days in the shop', 'decimal'),
    column('dueDate', 'Due date', 'datetime'),
    column('dueState', 'Due state', 'text'),
    column('lastActivity', 'Last activity', 'datetime'),
  ],
  defaultSort: { key: 'daysInShop', dir: 'desc' },
  sorts: {
    plate: { column: 'plate', cast: 'text' },
    ticketId: { column: 'ticketId', cast: 'text' },
    garage: { column: 'garage', cast: 'text' },
    status: { column: 'status', cast: 'text' },
    priority: { column: '_priority', cast: 'int4' },
    daysInShop: { column: 'daysInShop', cast: 'float8' },
    dueDate: { column: 'dueDate', cast: 'timestamptz' },
    dueState: { column: 'dueState', cast: 'text' },
    lastActivity: { column: 'lastActivity', cast: 'timestamptz' },
  },
  summary: [
    { id: 'inShop', label: 'Trucks in the shop', type: 'int' },
    {
      id: 'overdue',
      label: 'Overdue',
      type: 'int',
      drill: { filter: 'dueResult', value: 'OVERDUE' },
    },
    { id: 'dueSoon', label: 'Due soon', type: 'int' },
    { id: 'outsourced', label: 'Outsourced now', type: 'int' },
  ],
  // A snapshot: weekly and monthly send the list as of that morning (QA, Samuel)
  frequencies: ['DAILY', 'WEEKLY', 'MONTHLY'],
  extraKeys: [],
  source,

  async summarize(tx, ctx) {
    const [row] = await tx.$queryRaw<Record<string, number | null>[]>`
      SELECT COUNT(DISTINCT r."_vehicle")::int AS "inShop",
        COUNT(*) FILTER (WHERE r."_due" = 'OVERDUE')::int AS "overdue",
        COUNT(*) FILTER (WHERE r."_due" = 'DUE_SOON')::int AS "dueSoon",
        COUNT(*) FILTER (WHERE r."_atShop")::int AS "outsourced"
      FROM (${source(ctx)}) r`;
    return row;
  },
};
