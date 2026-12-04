import { Prisma } from '@prisma/client';
import { OPEN_STATUSES } from '../../vrms/ticket-statuses';
import type {
  ReportContext,
  ReportDefinition,
  ReportRow,
} from '../report-types';

// Spec 0041, AC-8 (FR-002): a snapshot of open tickets whose due date is before now.

type OverdueRow = {
  plate: string;
  ticketId: string;
  garage: string;
  status: string;
  priority: string;
  mechanics: string | null;
  dueDate: Date;
  daysOverdue: number;
  dueSource: string | null;
  outsideShop: string | null;
};

function where(ctx: ReportContext): Prisma.Sql {
  const f = ctx.filters;
  const parts: Prisma.Sql[] = [
    Prisma.sql`t.repair_status = ANY(${OPEN_STATUSES}::"RepairStatus"[])`,
    Prisma.sql`t.due_at < ${ctx.now}::timestamptz`,
    ctx.scope,
  ];
  if (f.garageId)
    parts.push(Prisma.sql`t.garage_id = ANY(${f.garageId}::uuid[])`);
  if (f.status) {
    parts.push(
      Prisma.sql`t.repair_status = ANY(${f.status}::"RepairStatus"[])`,
    );
  }
  if (f.priority) {
    parts.push(Prisma.sql`t.priority = ANY(${f.priority}::"RepairPriority"[])`);
  }
  if (f.mechanicId) {
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM ticket_assignments ta
      WHERE ta.repair_ticket_id = t.id AND ta.mechanic_id = ANY(${f.mechanicId}::uuid[]))`);
  }
  if (f.categoryId) {
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM repair_issues ri
      WHERE ri.repair_ticket_id = t.id AND ri.category_id = ANY(${f.categoryId}::uuid[]))`);
  }
  if (f.sourcing?.length === 1) {
    const has = Prisma.sql`EXISTS (SELECT 1 FROM outsourced_jobs j WHERE j.repair_ticket_id = t.id)`;
    parts.push(f.sourcing[0] === 'outsourced' ? has : Prisma.sql`NOT ${has}`);
  }
  return Prisma.join(parts, ' AND ');
}

const FROM = Prisma.sql`FROM repair_tickets t
  JOIN vehicles v ON v.id = t.vehicle_id
  JOIN garages g ON g.id = t.garage_id`;

const DAYS_OVERDUE = (now: Date) =>
  Prisma.sql`ROUND((EXTRACT(EPOCH FROM (${now}::timestamptz - t.due_at)) / 86400)::numeric, 1)::float8`;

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
    {
      id: 'plate',
      label: 'Plate',
      type: 'plate',
      default: true,
      sortable: true,
    },
    {
      id: 'ticketId',
      label: 'Ticket ID',
      type: 'text',
      default: true,
      sortable: true,
    },
    {
      id: 'garage',
      label: 'Garage',
      type: 'text',
      default: true,
      sortable: true,
    },
    {
      id: 'status',
      label: 'Status',
      type: 'status',
      default: true,
      sortable: true,
    },
    {
      id: 'priority',
      label: 'Priority',
      type: 'priority',
      default: true,
      sortable: true,
    },
    {
      id: 'mechanics',
      label: 'Mechanics',
      type: 'text',
      default: true,
      sortable: false,
    },
    {
      id: 'dueDate',
      label: 'Due date',
      type: 'datetime',
      default: true,
      sortable: true,
    },
    {
      id: 'daysOverdue',
      label: 'Days overdue',
      type: 'decimal',
      default: true,
      sortable: true,
    },
    {
      id: 'dueSource',
      label: 'Due source',
      type: 'text',
      default: true,
      sortable: false,
    },
    {
      id: 'outsideShop',
      label: 'Outside shop',
      type: 'text',
      default: true,
      sortable: false,
    },
  ],
  defaultSort: { key: 'daysOverdue', dir: 'desc' },
  sortSql: {
    plate: Prisma.sql`v.plate_number`,
    ticketId: Prisma.sql`t.repair_number`,
    garage: Prisma.sql`g.name`,
    status: Prisma.sql`t.repair_status::text`,
    priority: Prisma.sql`CASE t.priority WHEN 'CRITICAL' THEN 4 WHEN 'HIGH' THEN 3 WHEN 'MEDIUM' THEN 2 ELSE 1 END`,
    dueDate: Prisma.sql`t.due_at`,
    // The older the due date, the more overdue, so this runs against due_at
    daysOverdue: Prisma.sql`-EXTRACT(EPOCH FROM t.due_at)`,
  },
  summary: [
    { id: 'overdue', label: 'Overdue tickets', type: 'int' },
    { id: 'avgDaysOverdue', label: 'Average days overdue', type: 'decimal' },
    { id: 'oldestDays', label: 'Oldest (days)', type: 'decimal' },
    { id: 'criticalOrHigh', label: 'Critical or High', type: 'int' },
  ],
  frequencies: ['DAILY'],
  extraKeys: [],

  async rows(tx, ctx): Promise<ReportRow[]> {
    const dir = Prisma.raw(ctx.sort.dir === 'desc' ? 'DESC' : 'ASC');
    const order = Prisma.sql`${overdueTickets.sortSql[ctx.sort.key]} ${dir}, t.id`;
    const rows = await tx.$queryRaw<OverdueRow[]>`
      SELECT v.plate_number AS "plate", t.repair_number AS "ticketId", g.name AS "garage",
        t.repair_status::text AS "status", t.priority::text AS "priority",
        (SELECT string_agg(m.name, ', ' ORDER BY ta.assigned_at)
           FROM ticket_assignments ta JOIN mechanics m ON m.id = ta.mechanic_id
          WHERE ta.repair_ticket_id = t.id) AS "mechanics",
        t.due_at AS "dueDate", ${DAYS_OVERDUE(ctx.now)} AS "daysOverdue",
        CASE t.due_at_source WHEN 'MANUAL' THEN 'Set by hand' WHEN 'OUTSOURCE' THEN 'Shop return'
          WHEN 'PRIORITY' THEN 'Automatic' WHEN 'ISSUE_TYPE' THEN 'Automatic' END AS "dueSource",
        (SELECT j.shop_name FROM outsourced_jobs j WHERE j.repair_ticket_id = t.id
          ORDER BY j.sent_at DESC, j.id DESC LIMIT 1) AS "outsideShop"
      ${FROM}
      WHERE ${where(ctx)}
      ORDER BY ${order}
      LIMIT ${ctx.limit} OFFSET ${(ctx.page - 1) * ctx.limit}`;
    return rows.map((r) => ({ ...r, dueDate: r.dueDate.toISOString() }));
  },

  async count(tx, ctx) {
    const [row] = await tx.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n ${FROM} WHERE ${where(ctx)}`;
    return row?.n ?? 0;
  },

  async summarize(tx, ctx) {
    const [row] = await tx.$queryRaw<
      {
        overdue: number;
        avg: number | null;
        oldest: number | null;
        crit: number;
      }[]
    >`
      SELECT COUNT(*)::int AS overdue,
        ROUND(AVG(${DAYS_OVERDUE(ctx.now)})::numeric, 1)::float8 AS avg,
        MAX(${DAYS_OVERDUE(ctx.now)}) AS oldest,
        COUNT(*) FILTER (WHERE t.priority IN ('CRITICAL', 'HIGH'))::int AS crit
      ${FROM} WHERE ${where(ctx)}`;
    return {
      overdue: row?.overdue ?? 0,
      avgDaysOverdue: row?.avg ?? null,
      oldestDays: row?.oldest ?? null,
      criticalOrHigh: row?.crit ?? 0,
    };
  },
};
