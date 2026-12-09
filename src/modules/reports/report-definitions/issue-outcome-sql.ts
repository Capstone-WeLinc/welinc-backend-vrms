import { Prisma } from '@prisma/client';

// Spec 0043 (AC-6, AC-14) and spec 0041 (AC-6, AC-9, AC-11): the shared SQL rules for whether a
// repair or issue is a comeback (linked to an earlier issue) or missed first time (sent back at
// verification or repeated on a later non-cancelled ticket), optionally narrowed to issue types.

function issueCategoryWhere(
  issueAlias: Prisma.Sql,
  categoryIds?: string[],
): Prisma.Sql {
  if (!categoryIds || categoryIds.length === 0) return Prisma.empty;
  return Prisma.sql`AND ${issueAlias}.category_id = ANY(${categoryIds}::uuid[])`;
}

/** Whether issue row `issueAlias` was ever sent back or repeated on a non-cancelled ticket. */
export function issueMissedFirstTimeSql(issueAlias: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(${issueAlias}.first_returned_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM repair_issues l
    JOIN repair_tickets lt ON lt.id = l.repair_ticket_id
    WHERE l.repeat_of_issue_id = ${issueAlias}.id
      AND lt.repair_status <> 'CANCELLED'))`;
}

/** Whether ticket `t` has an issue (of `categoryIds`, when given) linked to an earlier issue. */
export function isRepeatTicketSql(categoryIds?: string[]): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM repair_issues ri
    WHERE ri.repair_ticket_id = t.id
      ${issueCategoryWhere(Prisma.raw('ri'), categoryIds)}
      AND ri.repeat_of_issue_id IS NOT NULL)`;
}

/** Whether ticket `t` has an issue (of `categoryIds`, when given) that missed Fixed first time. */
export function hasMissedIssueSql(categoryIds?: string[]): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM repair_issues ri
    WHERE ri.repair_ticket_id = t.id
      ${issueCategoryWhere(Prisma.raw('ri'), categoryIds)}
      AND ${issueMissedFirstTimeSql(Prisma.raw('ri'))})`;
}

/** Count of issues on ticket `t` (of `categoryIds`, when given). */
export function issueCountSql(categoryIds?: string[]): Prisma.Sql {
  return Prisma.sql`(SELECT COUNT(*)::int FROM repair_issues ri
    WHERE ri.repair_ticket_id = t.id
      ${issueCategoryWhere(Prisma.raw('ri'), categoryIds)})`;
}

/** Count of issues on ticket `t` (of `categoryIds`, when given) that missed Fixed first time. */
export function missedIssueCountSql(categoryIds?: string[]): Prisma.Sql {
  return Prisma.sql`(SELECT COUNT(*)::int FROM repair_issues ri
    WHERE ri.repair_ticket_id = t.id
      ${issueCategoryWhere(Prisma.raw('ri'), categoryIds)}
      AND ${issueMissedFirstTimeSql(Prisma.raw('ri'))})`;
}
