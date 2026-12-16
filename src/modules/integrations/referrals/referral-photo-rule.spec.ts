import {
  type FailedCopy,
  NOT_COPIED_IN_TIME,
  NOT_USABLE,
  photoNextState,
  REFUSED_BY_VMMS,
  REMOVED_IN_VMMS,
} from './referral-photo-rule';

// covers: spec 0052 AC-11 (the retry rule of a photo copy)

const START = new Date('2026-12-16T01:00:00Z');
const answer = (status: number): FailedCopy => ({
  kind: 'answer',
  status,
  error: null,
});
const next = (outcome: FailedCopy, attempts = 1, now = START) =>
  photoNextState(outcome, { attempts, firstAttemptAt: START }, now);

describe('photoNextState', () => {
  it.each([401, 403, 408, 429, 500, 503])(
    'tries again after %i, 30 s then 60 s',
    (status) => {
      expect(next(answer(status))).toMatchObject({
        state: 'PENDING',
        lastStatusCode: status,
        nextAttemptAt: new Date(START.getTime() + 30_000),
      });
      expect(next(answer(status), 2).nextAttemptAt).toEqual(
        new Date(START.getTime() + 60_000),
      );
    },
  );

  it('tries again after no answer, at most an hour later', () => {
    const outcome: FailedCopy = { kind: 'no_answer', error: 'TimeoutError' };
    expect(next(outcome, 12)).toMatchObject({
      state: 'PENDING',
      lastError: 'TimeoutError',
      nextAttemptAt: new Date(START.getTime() + 3_600_000),
    });
  });

  it.each([404, 410])('skips a photo VMMS no longer has (%i)', (status) => {
    expect(next(answer(status))).toMatchObject({
      state: 'SKIPPED',
      reason: REMOVED_IN_VMMS,
    });
  });

  it('skips bytes VRMS can not keep', () => {
    expect(next({ kind: 'unusable', error: 'FILE_TOO_LARGE' })).toMatchObject({
      state: 'SKIPPED',
      reason: NOT_USABLE,
      lastError: 'FILE_TOO_LARGE',
    });
  });

  it('fails at once on any other 4xx, with its code kept', () => {
    expect(next(answer(400))).toMatchObject({
      state: 'FAILED',
      reason: REFUSED_BY_VMMS,
      lastStatusCode: 400,
    });
  });

  it('fails when 24 hours have passed since the first try', () => {
    const late = new Date(START.getTime() + 24 * 3_600_000);
    expect(next(answer(503), 30, late)).toMatchObject({
      state: 'FAILED',
      reason: NOT_COPIED_IN_TIME,
      lastStatusCode: 503,
    });
    const before = new Date(late.getTime() - 1);
    expect(next(answer(503), 30, before).state).toBe('PENDING');
  });
});
