import { Prisma } from '@prisma/client';
import type {
  ReportContext,
  ReportDefinition,
  ReportRow,
} from './report-types';

// Spec 0041, Feature design: count, preview pages (OFFSET) and export batches (keyset on
// (sortValue, id)) all wrap the definition's one `source` select, so a file can't drift from
// the screen. Sort columns come from the definition's fixed map, never from the request.

export const EXPORT_BATCH = 500;

/** Where the last export batch ended: the sort value as text, and the row id. */
export type Cursor = { value: string | null; id: string };

function sortParts(def: ReportDefinition, ctx: ReportContext) {
  const sort = def.sorts[ctx.sort.key] ?? def.sorts[def.defaultSort.key];
  return {
    // Fixed identifiers and types from the definition
    column: Prisma.raw(`r."${sort.column}"`),
    cast: Prisma.raw(sort.cast),
    dir: Prisma.raw(ctx.sort.dir === 'desc' ? 'DESC' : 'ASC'),
    after: Prisma.raw(ctx.sort.dir === 'desc' ? '<' : '>'),
  };
}

/** Drops the hidden `_` columns and turns dates into ISO strings. */
function shape(rows: ReportRow[]): Record<string, string | number | null>[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row)
        .filter(([k]) => !k.startsWith('_'))
        .map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]),
    ),
  );
}

export async function countRows(
  tx: Prisma.TransactionClient,
  def: ReportDefinition,
  ctx: ReportContext,
): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM (${def.source(ctx)}) r`;
  return row?.n ?? 0;
}

export async function pageRows(
  tx: Prisma.TransactionClient,
  def: ReportDefinition,
  ctx: ReportContext,
) {
  const s = sortParts(def, ctx);
  const rows = await tx.$queryRaw<ReportRow[]>`
    SELECT * FROM (${def.source(ctx)}) r
    ORDER BY ${s.column} ${s.dir} NULLS LAST, r."_id"
    LIMIT ${ctx.limit} OFFSET ${(ctx.page - 1) * ctx.limit}`;
  // The preview alone names each row's ticket, so the screen can link it. Not a column, and
  // export batches never carry it.
  return shape(rows).map((row, i) => {
    const ticket = rows[i]._ticket;
    return typeof ticket === 'string' ? { ...row, ticketUuid: ticket } : row;
  });
}

/** One export batch after `cursor`; `next` is null when the result is done. */
export async function batchRows(
  tx: Prisma.TransactionClient,
  def: ReportDefinition,
  ctx: ReportContext,
  cursor: Cursor | null,
  size = EXPORT_BATCH,
) {
  const s = sortParts(def, ctx);
  let after = Prisma.sql`TRUE`;
  if (cursor && cursor.value === null) {
    after = Prisma.sql`(${s.column} IS NULL AND r."_id" > ${cursor.id})`;
  } else if (cursor) {
    const value = Prisma.sql`CAST(${cursor.value} AS ${s.cast})`;
    after = Prisma.sql`(${s.column} IS NULL OR ${s.column} ${s.after} ${value}
      OR (${s.column} = ${value} AND r."_id" > ${cursor.id}))`;
  }
  const rows = await tx.$queryRaw<ReportRow[]>`
    SELECT *, ${s.column}::text AS "_k" FROM (${def.source(ctx)}) r
    WHERE ${after}
    ORDER BY ${s.column} ${s.dir} NULLS LAST, r."_id"
    LIMIT ${size}`;
  const last = rows[rows.length - 1];
  return {
    rows: shape(rows),
    next:
      rows.length < size
        ? null
        : { value: last._k as string | null, id: last._id as string },
  };
}
