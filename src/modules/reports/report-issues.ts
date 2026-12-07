import { Prisma } from '@prisma/client';
import type { ReportContext, ReportDefinition } from './report-types';
import { MECHANICS } from './report-definitions/ticket-sql';
import type { FileColumn, FileRow } from './writers/format';

// Spec 0041, AC-20: the Issues sheet, one row per issue of the exported tickets. Its columns are
// fixed and hold no money.

export const ISSUE_COLUMNS: FileColumn[] = [
  { id: 'ticketId', label: 'Ticket ID', type: 'text' },
  { id: 'plate', label: 'Plate', type: 'plate' },
  { id: 'issueType', label: 'Issue type', type: 'text' },
  { id: 'description', label: 'Description', type: 'text' },
  { id: 'rootCause', label: 'Root cause', type: 'text' },
  { id: 'knownFix', label: 'Known fix used', type: 'text' },
  { id: 'hoursEntered', label: 'Hours entered', type: 'decimal' },
  { id: 'hoursLogged', label: 'Hours logged', type: 'decimal' },
  { id: 'fixedBy', label: 'Fixed by', type: 'text' },
];

const issuesOf = (def: ReportDefinition, ctx: ReportContext) => Prisma.sql`
  FROM repair_issues i
  JOIN repair_tickets t ON t.id = i.repair_ticket_id
  JOIN vehicles v ON v.id = t.vehicle_id
  LEFT JOIN issue_categories c ON c.id = i.category_id
  LEFT JOIN knowledge_entries k ON k.id = i.knowledge_entry_id
  WHERE t.id::text IN (SELECT r."_id" FROM (${def.source(ctx)}) r)`;

export async function countIssues(
  tx: Prisma.TransactionClient,
  def: ReportDefinition,
  ctx: ReportContext,
): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    SELECT COUNT(*)::int AS n ${issuesOf(def, ctx)}`;
  return row?.n ?? 0;
}

/** One batch after the issue id `after`, ordered by id. */
export async function issueBatch(
  tx: Prisma.TransactionClient,
  def: ReportDefinition,
  ctx: ReportContext,
  after: string,
  size: number,
) {
  const rows = await tx.$queryRaw<(FileRow & { _id: string })[]>`
    SELECT i.id::text AS "_id", t.repair_number AS "ticketId", v.plate_number AS "plate",
      c.name AS "issueType", i.description AS "description",
      i.resolution_note AS "rootCause", k.name AS "knownFix",
      i.hours_spent::float8 AS "hoursEntered", i.logged_hours::float8 AS "hoursLogged",
      ${MECHANICS} AS "fixedBy"
    ${issuesOf(def, ctx)} AND i.id::text > ${after}
    ORDER BY i.id::text
    LIMIT ${size}`;
  return {
    rows: rows as FileRow[],
    next: rows.length < size ? null : rows[rows.length - 1]._id,
  };
}
