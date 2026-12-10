import {
  dueResult,
  onTimePercent,
  tileRatio,
  withRatio,
  type DueInput,
} from './due-result';

const H = 3_600_000;
const now = new Date('2026-12-05T06:00:00Z');
const at = (h: number) => new Date(now.getTime() + h * H);

function ticket(over: Partial<DueInput> = {}): DueInput {
  return {
    repairStatus: 'IN_PROGRESS',
    createdAt: at(-100),
    dueAt: at(100),
    closedAt: null,
    ...over,
  };
}

describe('dueResult (spec 0041 due result table)', () => {
  it('open with no due date is No due date', () => {
    expect(dueResult(ticket({ dueAt: null }), now, 24)).toBe('NO_DUE_DATE');
  });

  // Spec 0049, AC-14: On hold reads its open hold's expected date, never dueAt
  it('On hold is Overdue only past its hold date, and never Due soon', () => {
    const held = (expectedAt: Date, dueAt: Date | null) =>
      ticket({ repairStatus: 'ON_HOLD', dueAt, holds: [{ expectedAt }] });
    expect(dueResult(held(at(-1), at(100)), now, 24)).toBe('OVERDUE');
    expect(dueResult(held(at(-1), null), now, 24)).toBe('OVERDUE');
    expect(dueResult(held(at(5), at(-10)), now, 24)).toBe('ON_TRACK');
    expect(dueResult(held(at(5), at(2)), now, 24)).toBe('ON_TRACK');
    expect(dueResult(held(at(5), null), now, 24)).toBe('NO_DUE_DATE');
  });

  it('open with dueAt before now is Overdue', () => {
    expect(dueResult(ticket({ dueAt: at(-1) }), now, 24)).toBe('OVERDUE');
  });

  it('open with dueAt equal to now is not yet overdue (strictly before)', () => {
    expect(dueResult(ticket({ dueAt: at(0) }), now, 24)).toBe('DUE_SOON');
  });

  it('open from dueSoonAt on is Due soon', () => {
    // window 24 h: due in 24 h is exactly the boundary
    expect(dueResult(ticket({ dueAt: at(24) }), now, 24)).toBe('DUE_SOON');
    expect(dueResult(ticket({ dueAt: at(10) }), now, 24)).toBe('DUE_SOON');
  });

  it('open before the Due soon window is On track', () => {
    expect(dueResult(ticket({ dueAt: at(25) }), now, 24)).toBe('ON_TRACK');
  });

  it('the window is at most half the ticket time (short ticket)', () => {
    // 10 h ticket: window is 5 h, so 8 h left is still On track
    const t = ticket({ createdAt: at(-2), dueAt: at(8) });
    expect(dueResult(t, now, 24)).toBe('ON_TRACK');
    expect(dueResult({ ...t, dueAt: at(2) }, now, 24)).toBe('DUE_SOON');
  });

  it('CLOSED on or before dueAt is On time', () => {
    const t = ticket({
      repairStatus: 'CLOSED',
      dueAt: at(-10),
      closedAt: at(-10),
    });
    expect(dueResult(t, now, 24)).toBe('ON_TIME');
    expect(dueResult({ ...t, closedAt: at(-20) }, now, 24)).toBe('ON_TIME');
  });

  it('CLOSED after dueAt is Late', () => {
    const t = ticket({
      repairStatus: 'CLOSED',
      dueAt: at(-10),
      closedAt: at(-9),
    });
    expect(dueResult(t, now, 24)).toBe('LATE');
  });

  it('a reclosed ticket is judged on its latest closedAt', () => {
    const first = ticket({
      repairStatus: 'CLOSED',
      dueAt: at(-10),
      closedAt: at(-12),
    });
    expect(dueResult(first, now, 24)).toBe('ON_TIME');
    expect(dueResult({ ...first, closedAt: at(-2) }, now, 24)).toBe('LATE');
  });

  it('CLOSED with no dueAt is No due date', () => {
    const t = ticket({ repairStatus: 'CLOSED', dueAt: null, closedAt: at(-1) });
    expect(dueResult(t, now, 24)).toBe('NO_DUE_DATE');
  });

  it('CANCELLED is blank, with or without a due date', () => {
    const t = ticket({ repairStatus: 'CANCELLED', closedAt: at(-1) });
    expect(dueResult(t, now, 24)).toBeNull();
    expect(dueResult({ ...t, dueAt: null }, now, 24)).toBeNull();
  });
});

describe('onTimePercent', () => {
  it('is on time over on time plus late, one decimal', () => {
    expect(onTimePercent(2, 1)).toBe(66.7);
    expect(onTimePercent(4, 0)).toBe(100);
  });
  it('is blank when nothing was judged', () => {
    expect(onTimePercent(0, 0)).toBeNull();
  });
});

describe('tileRatio', () => {
  const tile = { ratio: { count: 'onTime', of: 'dated' } };

  it('gives the two counts, and none without dated repairs or a ratio', () => {
    expect(tileRatio(tile, { onTime: 36, dated: 40 })).toEqual({
      count: 36,
      of: 40,
    });
    expect(tileRatio(tile, { onTime: 0, dated: 0 })).toBeNull();
    expect(tileRatio({}, { onTime: 1, dated: 1 })).toBeNull();
  });

  it('writes them after the value', () => {
    expect(withRatio('90%', { count: 36, of: 40 })).toBe('90% (36 of 40)');
    expect(withRatio('none', null)).toBe('none');
  });
});
