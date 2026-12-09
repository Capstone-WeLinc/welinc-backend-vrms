import { Prisma } from '@prisma/client';
import type { ReportContext, ReportDefinition } from '../report-types';
import { isRepeatTicketSql } from './issue-outcome-sql';
import {
  allOf,
  column,
  inPeriod,
  MAKE_MODEL,
  MONEY,
  TICKET_FROM,
  ticketWhere,
} from './ticket-sql';

// Spec 0041, AC-11: one row per truck with a ticket created in the period (cancelled tickets
// are no repair). Days in the shop is the union of the truck's ticket intervals clipped to the
// period, so two tickets on the same days count once.

const NOT_CANCELLED = Prisma.sql`t.repair_status <> 'CANCELLED'`;

function source(ctx: ReportContext): Prisma.Sql {
  const where = allOf([
    NOT_CANCELLED,
    inPeriod(Prisma.sql`t.created_at`, ctx),
    ...ticketWhere(ctx),
  ]);
  const end = Prisma.sql`GREATEST(COALESCE(t.closed_at, ${ctx.now}::timestamptz), t.created_at)`;
  const window = ctx.period
    ? Prisma.sql`tstzrange(${ctx.period.from}::timestamptz, ${ctx.period.to}::timestamptz)`
    : Prisma.sql`tstzrange(NULL, NULL)`;
  const shopDays = Prisma.sql`(SELECT COALESCE(ROUND((SUM(EXTRACT(EPOCH FROM (upper(u) - lower(u)))) / 86400)::numeric, 1), 0)::float8
    FROM unnest((SELECT range_agg(tstzrange(t.created_at, ${end}) * ${window})
      FROM repair_tickets t
      WHERE ${allOf([Prisma.sql`t.vehicle_id = x.vehicle_id`, NOT_CANCELLED, ...ticketWhere(ctx)])})) u)`;
  return Prisma.sql`SELECT x.vehicle_id::text AS "_id", x.plate AS "plate",
      x.make_model AS "makeModel", lv.name AS "vehicleType", x.garage AS "garage",
      x.repairs AS "repairs", x.repeats AS "repeatRepairs", ${shopDays} AS "daysInShop",
      x.last_repair AS "lastRepair", x.total AS "totalCost",
      ROUND((x.total / x.repairs)::numeric, 2)::float8 AS "costPerRepair"
    FROM (
      SELECT t.vehicle_id, v.plate_number AS plate, ${MAKE_MODEL} AS make_model,
        v.vehicle_type_id,
        (array_agg(g.name ORDER BY t.created_at DESC, t.id DESC))[1] AS garage,
        COUNT(*)::int AS repairs,
        COUNT(*) FILTER (WHERE ${isRepeatTicketSql(ctx.filters.categoryId)})::int AS repeats,
        MAX(t.created_at) AS last_repair,
        COALESCE(SUM(t.total_cost), 0)::float8 AS total
      ${TICKET_FROM}
      WHERE ${where}
      GROUP BY t.vehicle_id, v.plate_number, v.make, v.model, v.vehicle_type_id
    ) x
    LEFT JOIN lookup_values lv ON lv.id = x.vehicle_type_id`;
}

export const repairsPerVehicle: ReportDefinition = {
  key: 'repairs-per-vehicle',
  title: 'Repairs per vehicle',
  description: 'Which trucks came in, how often and what they cost.',
  group: 'Repairs',
  dateBasis: 'created',
  filters: ['period', 'garageId', 'vehicleId', 'categoryId'],
  columns: [
    column('plate', 'Plate', 'plate'),
    column('makeModel', 'Make and model', 'text'),
    column('vehicleType', 'Vehicle type', 'text'),
    column('garage', 'Garage', 'text'),
    column('repairs', 'Repairs', 'int'),
    column('repeatRepairs', 'Comebacks', 'int'),
    column('daysInShop', 'Days in the shop', 'decimal'),
    column('lastRepair', 'Last repair', 'date'),
    column('totalCost', 'Total cost', 'peso', MONEY),
    column('costPerRepair', 'Cost per repair', 'peso', MONEY),
  ],
  defaultSort: { key: 'repairs', dir: 'desc' },
  sorts: {
    plate: { column: 'plate', cast: 'text' },
    makeModel: { column: 'makeModel', cast: 'text' },
    vehicleType: { column: 'vehicleType', cast: 'text' },
    garage: { column: 'garage', cast: 'text' },
    repairs: { column: 'repairs', cast: 'int4' },
    repeatRepairs: { column: 'repeatRepairs', cast: 'int4' },
    daysInShop: { column: 'daysInShop', cast: 'float8' },
    lastRepair: { column: 'lastRepair', cast: 'timestamptz' },
    totalCost: { column: 'totalCost', cast: 'float8' },
    costPerRepair: { column: 'costPerRepair', cast: 'float8' },
  },
  summary: [
    { id: 'trucks', label: 'Trucks repaired', type: 'int' },
    { id: 'repeatRepairs', label: 'Comebacks', type: 'int' },
    { id: 'daysInShop', label: 'Days in the shop', type: 'decimal' },
    { id: 'totalCost', label: 'Total cost', type: 'peso', ...MONEY },
  ],
  frequencies: ['MONTHLY', 'YEARLY'],
  extraKeys: [],
  source,

  async summarize(tx, ctx) {
    const [row] = await tx.$queryRaw<Record<string, number | null>[]>`
      SELECT COUNT(*)::int AS "trucks",
        COALESCE(SUM(r."repeatRepairs"), 0)::int AS "repeatRepairs",
        COALESCE(ROUND(SUM(r."daysInShop")::numeric, 1), 0)::float8 AS "daysInShop",
        COALESCE(SUM(r."totalCost"), 0)::float8 AS "totalCost"
      FROM (${source(ctx)}) r`;
    return row;
  },
};
