import {
  clampHoldTime,
  decisionReason,
  dueAfterLateReject,
  expectedAtProblem,
  heldDueAt,
  holdConfirmOverdue,
  holdIsLate,
  holdProblems,
  holdStartBmsReason,
  holdTooLong,
  restoredDueAt,
  restoredSource,
  workLeftMinutes,
} from './hold-rules';

// covers: spec 0049 AC-5, AC-7, AC-9, AC-11, AC-14, AC-15, AC-25 (the pure hold rules)

const H = 3_600_000;
const NOW = new Date('2026-12-10T02:00:00.000Z');
const at = (hours: number) => new Date(NOW.getTime() + hours * H);

describe('clampHoldTime (AC-5)', () => {
  const changed = at(-3);

  it('uses now without a queued time', () => {
    expect(clampHoldTime(undefined, changed, NOW)).toEqual(NOW);
  });

  it('keeps a queued time 40 minutes ago', () => {
    const queued = new Date(NOW.getTime() - 40 * 60_000);
    expect(clampHoldTime(queued, changed, NOW)).toEqual(queued);
  });

  it('clamps a queued time before the status change to the status change', () => {
    expect(clampHoldTime(at(-5), changed, NOW)).toEqual(changed);
  });

  it('allows up to 2 minutes ahead, and answers now past that', () => {
    const skew = new Date(NOW.getTime() + 60_000);
    expect(clampHoldTime(skew, changed, NOW)).toEqual(skew);
    expect(clampHoldTime(at(1), changed, NOW)).toEqual(NOW);
  });
});

describe('expectedAtProblem and holdProblems (AC-5, AC-7)', () => {
  const base = {
    code: 'parts',
    note: null,
    expectedAt: at(24),
    startedAt: NOW,
    parts: [{ name: 'Brake pads', quantity: 2, supplier: null }],
  };

  it('accepts a parts hold with parts and a date within 60 days', () => {
    expect(holdProblems(base)).toBeNull();
  });

  it('wants the date after the start and within 60 days of it', () => {
    expect(expectedAtProblem(NOW, NOW)).toMatch(/after/);
    expect(expectedAtProblem(at(60 * 24 + 1), NOW)).toMatch(/60 days/);
    expect(expectedAtProblem(at(60 * 24), NOW)).toBeNull();
  });

  it('judges the date against a queued start, so a queued hold already past its date passes', () => {
    const queuedStart = at(-48);
    expect(
      holdProblems({ ...base, startedAt: queuedStart, expectedAt: at(-24) }),
    ).toBeNull();
  });

  it('wants parts on a parts hold and none on another', () => {
    expect(holdProblems({ ...base, parts: [] })).toEqual({
      parts: 'List the parts you are waiting for.',
    });
    expect(holdProblems({ ...base, code: 'tool' })).toEqual({
      parts: 'Only a parts hold lists parts.',
    });
    expect(holdProblems({ ...base, code: 'tool', parts: [] })).toBeNull();
  });

  it('wants a note on Other, at most 500 characters', () => {
    expect(holdProblems({ ...base, code: 'other', parts: [] })).toEqual({
      note: 'Say why the ticket is on hold.',
    });
    expect(
      holdProblems({
        ...base,
        code: 'other',
        parts: [],
        note: 'x'.repeat(501),
      }),
    ).toHaveProperty('note');
  });

  it('checks each part line: name 1 to 100, quantity 1 to 999, supplier up to 100', () => {
    const problems = holdProblems({
      ...base,
      parts: [
        { name: ' ', quantity: 0, supplier: 's'.repeat(101) },
        { name: 'n'.repeat(101), quantity: 1000 },
        { name: 'Ok', quantity: 999, supplier: 'Shop' },
      ],
    });
    expect(Object.keys(problems!).sort()).toEqual([
      'parts.0.name',
      'parts.0.quantity',
      'parts.0.supplier',
      'parts.1.name',
      'parts.1.quantity',
    ]);
  });

  it('decisionReason wants 5 to 500 characters after trimming', () => {
    expect(decisionReason('  Parts are in stock  ')).toBe('Parts are in stock');
    expect(() => decisionReason(' no ')).toThrow();
    expect(() => decisionReason('x'.repeat(501))).toThrow();
  });
});

describe('the paused due clock (AC-11)', () => {
  it('keeps the whole minutes from the start to the due date', () => {
    expect(workLeftMinutes(at(5), NOW)).toBe(300);
    expect(workLeftMinutes(new Date(NOW.getTime() + 90_500), NOW)).toBe(1);
  });

  it('keeps no extra time for a ticket already late, and none without a date', () => {
    expect(workLeftMinutes(at(-3), NOW)).toBe(0);
    expect(workLeftMinutes(null, NOW)).toBe(0);
  });

  it('dates a held ticket expectedAt plus the work left; no date keeps none', () => {
    expect(
      heldDueAt({
        expectedAt: at(48),
        workLeftMinutes: 300,
        dueAtBefore: at(5),
      }),
    ).toEqual(at(53));
    expect(
      heldDueAt({ expectedAt: at(48), workLeftMinutes: 0, dueAtBefore: null }),
    ).toBeNull();
  });

  it('restores the end time plus the work left (resume two days in, 5 h left)', () => {
    const end = at(48);
    expect(
      restoredDueAt({ workLeftMinutes: 300, dueAtBefore: at(5) }, end),
    ).toEqual(at(53));
    // Already 3 h late when held: due at the end time
    expect(
      restoredDueAt({ workLeftMinutes: 0, dueAtBefore: at(-3) }, end),
    ).toEqual(end);
  });

  it('goes back to the saved source', () => {
    expect(restoredSource({ dueSourceBefore: 'MANUAL' })).toBe('MANUAL');
    expect(restoredSource({ dueSourceBefore: null })).toBe('PRIORITY');
  });
});

describe('a rejection after the hold ended (AC-9)', () => {
  const hold = {
    startedAt: at(-48),
    endedAt: at(-8),
    endCause: 'RESUMED' as const,
    dueAtRestored: at(10),
  };

  it('moves the restored date back by the hold length', () => {
    expect(dueAfterLateReject(hold, { dueAt: at(10), open: true })).toEqual(
      at(-30),
    );
  });

  it('leaves a date changed since, a finished ticket, or an unrestored end alone', () => {
    expect(dueAfterLateReject(hold, { dueAt: at(12), open: true })).toBeNull();
    expect(dueAfterLateReject(hold, { dueAt: at(10), open: false })).toBeNull();
    expect(
      dueAfterLateReject(
        { ...hold, endCause: 'OUTSOURCED' },
        { dueAt: at(10), open: true },
      ),
    ).toBeNull();
    expect(
      dueAfterLateReject(
        { ...hold, dueAtRestored: null },
        { dueAt: at(10), open: true },
      ),
    ).toBeNull();
  });
});

describe('lateness and flags (AC-14, AC-15) and the BMS text (AC-25)', () => {
  it('is late only once the expected date has passed', () => {
    expect(holdIsLate({ expectedAt: at(-1) }, NOW)).toBe(true);
    expect(holdIsLate({ expectedAt: at(1) }, NOW)).toBe(false);
  });

  it('flags a hold to confirm past the hours, and a hold on too long past the days', () => {
    expect(holdConfirmOverdue({ startedAt: at(-25) }, 24, NOW)).toBe(true);
    expect(holdConfirmOverdue({ startedAt: at(-23) }, 24, NOW)).toBe(false);
    expect(holdTooLong({ startedAt: at(-24 * 8) }, 7, NOW)).toBe(true);
    expect(holdTooLong({ startedAt: at(-24 * 6) }, 7, NOW)).toBe(false);
  });

  it('reads "On hold, waiting for parts"', () => {
    expect(holdStartBmsReason('Waiting for parts')).toBe(
      'On hold, waiting for parts',
    );
  });
});
