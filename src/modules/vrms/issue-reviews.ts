import { ConflictException } from '@nestjs/common';
import { IssueReviewMark, Prisma } from '@prisma/client';

// Spec 0035 child 0002: the verifier's saved check of each issue on a ticket For verification.
// One current mark per issue lives on repair_issues; its history is the ISSUE_REVIEWED rows.
// Every path that changes an issue's work clears its mark, so a mark always describes the work
// the verifier saw. Automatic clears write no audit row: the work action's own row is there.

export const TICKET_NOT_FOR_VERIFICATION = 'TICKET_NOT_FOR_VERIFICATION';
export const ISSUES_NOT_FIXED = 'ISSUES_NOT_FIXED';

/** The columns a cleared mark is set to. */
export const NO_REVIEW = {
  reviewMark: null,
  reviewNote: null,
  reviewedByUserId: null,
  reviewedByName: null,
  reviewedAt: null,
} satisfies Prisma.RepairIssueUpdateManyMutationInput;

/** The mark as the API sends it: null when the issue has none. */
export function issueReview(issue: {
  reviewMark: IssueReviewMark | null;
  reviewNote: string | null;
  reviewedByUserId: string | null;
  reviewedByName: string | null;
  reviewedAt: Date | null;
}) {
  if (!issue.reviewMark) return null;
  return {
    mark: issue.reviewMark,
    note: issue.reviewNote,
    by: { id: issue.reviewedByUserId, name: issue.reviewedByName },
    at: issue.reviewedAt,
  };
}

/**
 * Clears the marks of these issues, in the caller's transaction (a step tick, an Edit steps save,
 * a known fix link, an issue edit, a knowledge entry copying steps). Only marked issues are
 * written, so an issue with no mark keeps its updatedAt.
 */
export async function clearIssueReviews(
  tx: Prisma.TransactionClient,
  issueIds: string[],
): Promise<void> {
  if (issueIds.length === 0) return;
  await tx.repairIssue.updateMany({
    where: { id: { in: issueIds }, reviewMark: { not: null } },
    data: NO_REVIEW,
  });
}

/** What Send for verification writes per issue, as compared for a GOOD mark. */
type WorkFacts = {
  id: string;
  reviewMark: IssueReviewMark | null;
  resolutionNote: string | null;
  hoursSpent: Prisma.Decimal | null;
  followedKnownFix: boolean | null;
};

const WORK_FACTS = {
  id: true,
  reviewMark: true,
  resolutionNote: true,
  hoursSpent: true,
  followedKnownFix: true,
} as const;

/** The marked issues' work facts, read under the ticket row lock before Send for verification writes. */
export function markedWork(
  tx: Prisma.TransactionClient,
  ticketId: string,
): Promise<WorkFacts[]> {
  return tx.repairIssue.findMany({
    where: { repairTicketId: ticketId, reviewMark: { not: null } },
    select: WORK_FACTS,
  });
}

const sameHours = (a: Prisma.Decimal | null, b: Prisma.Decimal | null) =>
  a == null || b == null ? a == b : a.equals(b);

/**
 * Send for verification again (M4): a NOT_FIXED mark always clears (the work was redone, so the
 * verifier looks again), a GOOD mark only when that issue's note, hours or followed choice
 * changed. `before` is markedWork read before the move's issue writes.
 */
export async function resetOnResend(
  tx: Prisma.TransactionClient,
  before: WorkFacts[],
): Promise<void> {
  if (before.length === 0) return;
  const after = new Map(
    (
      await tx.repairIssue.findMany({
        where: { id: { in: before.map((i) => i.id) } },
        select: WORK_FACTS,
      })
    ).map((i) => [i.id, i]),
  );
  const clear = before
    .filter((old) => {
      if (old.reviewMark === IssueReviewMark.NOT_FIXED) return true;
      const now = after.get(old.id);
      return (
        !now ||
        now.resolutionNote !== old.resolutionNote ||
        !sameHours(now.hoursSpent, old.hoursSpent) ||
        now.followedKnownFix !== old.followedKnownFix
      );
    })
    .map((i) => i.id);
  await clearIssueReviews(tx, clear);
}

/**
 * Verify and close (M5), under the row lock the move took: any NOT_FIXED mark refuses the close
 * with the issue ids, and every issue still unmarked is marked GOOD by the closer at the close
 * time. A sign-off covers every line of the job, so an unmarked issue is a checked one. No audit
 * row of its own: the close's row covers it.
 */
export async function closeReviews(
  tx: Prisma.TransactionClient,
  ticketId: string,
  closer: { sub: string; name: string },
  now: Date,
): Promise<void> {
  const notFixed = await tx.repairIssue.findMany({
    where: { repairTicketId: ticketId, reviewMark: IssueReviewMark.NOT_FIXED },
    select: { id: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  if (notFixed.length > 0) {
    throw new ConflictException({
      statusCode: 409,
      code: ISSUES_NOT_FIXED,
      message:
        'An issue is marked Not fixed. Return the ticket to the mechanic, or change the mark.',
      issueIds: notFixed.map((i) => i.id),
    });
  }
  await tx.repairIssue.updateMany({
    where: { repairTicketId: ticketId, reviewMark: null },
    data: {
      reviewMark: IssueReviewMark.GOOD,
      reviewNote: null,
      reviewedByUserId: closer.sub,
      reviewedByName: closer.name,
      reviewedAt: now,
    },
  });
}
