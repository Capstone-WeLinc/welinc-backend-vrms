import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  clearIssueReviews,
  closeReviews,
  issueReview,
  NO_REVIEW,
  resetOnResend,
} from './issue-reviews';

// Spec 0035 child 0002, AC-42 and AC-44 to AC-46: the presenter, the clear on work changes, the
// resend rule and the close rule.

const tx = (issues: { findMany?: jest.Mock; updateMany?: jest.Mock } = {}) => ({
  repairIssue: {
    findMany: issues.findMany ?? jest.fn().mockResolvedValue([]),
    updateMany: issues.updateMany ?? jest.fn().mockResolvedValue({ count: 0 }),
  },
});
type Tx = Parameters<typeof clearIssueReviews>[0];
const asTx = (t: ReturnType<typeof tx>) => t as unknown as Tx;

const work = (
  id: string,
  mark: 'GOOD' | 'NOT_FIXED',
  note = 'Bled the brakes',
) => ({
  id,
  reviewMark: mark,
  resolutionNote: note,
  hoursSpent: new Prisma.Decimal('1.5'),
  followedKnownFix: true,
});

describe('issueReview (AC-42)', () => {
  it('is null when unmarked and the mark with who and when otherwise', () => {
    expect(issueReview(NO_REVIEW)).toBeNull();
    const at = new Date('2026-12-04T01:00:00Z');
    expect(
      issueReview({
        reviewMark: 'GOOD',
        reviewNote: null,
        reviewedByUserId: 'u1',
        reviewedByName: 'Ramon Cruz',
        reviewedAt: at,
      }),
    ).toEqual({
      mark: 'GOOD',
      note: null,
      by: { id: 'u1', name: 'Ramon Cruz' },
      at,
    });
  });
});

describe('clearIssueReviews (AC-44)', () => {
  it('clears only marked issues, and does nothing for no ids', async () => {
    const t = tx({ updateMany: jest.fn().mockResolvedValue({ count: 1 }) });
    await clearIssueReviews(asTx(t), []);
    expect(t.repairIssue.updateMany).not.toHaveBeenCalled();
    await clearIssueReviews(asTx(t), ['i1']);
    expect(t.repairIssue.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['i1'] }, reviewMark: { not: null } },
      data: NO_REVIEW,
    });
  });
});

describe('resetOnResend (AC-45)', () => {
  it('clears Not fixed always, Good only when its note, hours or followed choice changed', async () => {
    const before = [
      work('kept', 'GOOD'),
      work('noteChanged', 'GOOD'),
      work('hoursChanged', 'GOOD'),
      work('notFixed', 'NOT_FIXED'),
    ];
    const after = [
      work('kept', 'GOOD'),
      work('noteChanged', 'GOOD', 'Replaced the pads'),
      { ...work('hoursChanged', 'GOOD'), hoursSpent: new Prisma.Decimal('2') },
      work('notFixed', 'NOT_FIXED'),
    ];
    const t = tx({ findMany: jest.fn().mockResolvedValue(after) });
    await resetOnResend(asTx(t), before);
    expect(t.repairIssue.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['noteChanged', 'hoursChanged', 'notFixed'] },
        reviewMark: { not: null },
      },
      data: NO_REVIEW,
    });
  });

  it('keeps every Good mark when nothing changed, and reads nothing with no marks', async () => {
    const t = tx({
      findMany: jest.fn().mockResolvedValue([work('a', 'GOOD')]),
    });
    await resetOnResend(asTx(t), [work('a', 'GOOD')]);
    expect(t.repairIssue.updateMany).not.toHaveBeenCalled();
    const empty = tx();
    await resetOnResend(asTx(empty), []);
    expect(empty.repairIssue.findMany).not.toHaveBeenCalled();
  });
});

describe('closeReviews (AC-46)', () => {
  const now = new Date('2026-12-04T02:00:00Z');
  const closer = { sub: 'u1', name: 'Ramon Cruz' };

  it('refuses with ISSUES_NOT_FIXED and the issue ids, filling nothing', async () => {
    const t = tx({
      findMany: jest.fn().mockResolvedValue([{ id: 'i2' }, { id: 'i3' }]),
    });
    const error = await closeReviews(asTx(t), 't1', closer, now).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      code: 'ISSUES_NOT_FIXED',
      issueIds: ['i2', 'i3'],
    });
    expect(t.repairIssue.updateMany).not.toHaveBeenCalled();
  });

  it('marks every unmarked issue Good by the closer at the close time', async () => {
    const t = tx();
    await closeReviews(asTx(t), 't1', closer, now);
    expect(t.repairIssue.updateMany).toHaveBeenCalledWith({
      where: { repairTicketId: 't1', reviewMark: null },
      data: {
        reviewMark: 'GOOD',
        reviewNote: null,
        reviewedByUserId: 'u1',
        reviewedByName: 'Ramon Cruz',
        reviewedAt: now,
      },
    });
  });
});
