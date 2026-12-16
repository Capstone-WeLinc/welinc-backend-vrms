import { buildSteps, resolveAnalyticsPeriod } from './analytics-period';
import {
  buildTicketSeries,
  EMPTY_TICKET_ROLLUP,
  measureAiNumber,
  measureTicketNumber,
  sortBreakdownRows,
  visibleNumberKeys,
  type TicketRollup,
} from './analytics-numbers';

function rollup(overrides: Partial<TicketRollup> = {}): TicketRollup {
  return { ...EMPTY_TICKET_ROLLUP, ...overrides };
}

describe('minimum repairs rule (spec 0043, AC-7)', () => {
  it('returns null for rates and averages at 4 samples, and shows them at 5; totals always show', () => {
    const four = rollup({
      tickets: 4,
      outsideTickets: 1,
      sumDays: 10,
      avgDays: 2.5,
      onTime: 3,
      late: 1,
      totalCost: 12500.5,
      repeatTickets: 1,
      issues: 4,
      missedIssues: 1,
    });

    expect(measureTicketNumber('closed', four, 5)).toEqual({
      value: 4,
      sample: 4,
    });
    expect(measureTicketNumber('spend', four, 5)).toEqual({
      value: 12500.5,
      sample: 4,
    });
    expect(measureTicketNumber('days', four, 5)).toEqual({
      value: null,
      sample: 4,
    });
    expect(measureTicketNumber('ontime', four, 5)).toEqual({
      value: null,
      sample: 4,
    });
    expect(measureTicketNumber('repeat', four, 5)).toEqual({
      value: null,
      sample: 4,
    });
    expect(measureTicketNumber('first', four, 5)).toEqual({
      value: null,
      sample: 4,
    });
    expect(measureAiNumber({ shown: 4, used: 3 }, 5)).toEqual({
      value: null,
      sample: 4,
    });

    const five = rollup({
      ...four,
      tickets: 5,
      sumDays: 12,
      avgDays: 2.4,
      onTime: 4,
      late: 1,
      issues: 5,
      missedIssues: 1,
    });
    expect(measureTicketNumber('days', five, 5)).toEqual({
      value: 2.4,
      sample: 5,
    });
    expect(measureTicketNumber('ontime', five, 5)).toEqual({
      value: 80,
      sample: 5,
    });
    expect(measureTicketNumber('repeat', five, 5)).toEqual({
      value: 20,
      sample: 5,
    });
    expect(measureTicketNumber('first', five, 5)).toEqual({
      value: 80,
      sample: 5,
    });
    expect(measureAiNumber({ shown: 5, used: 3 }, 5)).toEqual({
      value: 60,
      sample: 5,
    });
  });

  it('shows 0 for totals when there are no closed repairs, and leaves rates unrounded', () => {
    expect(measureTicketNumber('closed', EMPTY_TICKET_ROLLUP, 5)).toEqual({
      value: 0,
      sample: 0,
    });
    expect(measureTicketNumber('spend', EMPTY_TICKET_ROLLUP, 5)).toEqual({
      value: 0,
      sample: 0,
    });
    // 6 tickets, only 4 have a due date -> ontime sample is 4 (< 5) so null
    const undated = rollup({ tickets: 6, onTime: 3, late: 1 });
    expect(measureTicketNumber('ontime', undated, 5)).toEqual({
      value: null,
      sample: 4,
    });
    // 1 of 7 comebacks -> unrounded 14.2857...
    const seven = rollup({ tickets: 7, repeatTickets: 1 });
    expect(measureTicketNumber('repeat', seven, 5).value).toBeCloseTo(
      100 / 7,
      8,
    );
  });
});

describe('series pairing and parts (spec 0043, AC-12, AC-15)', () => {
  const now = new Date('2026-12-08T06:00:00.000Z');
  // 182 days (Mar 1..Aug 30, 6 months) vs previous 182 days (Aug 31..Mar 1, 7 months!)
  const p = resolveAnalyticsPeriod('custom', '2026-03-01', '2026-08-30', now);
  const curSteps = buildSteps(p.from, p.to, 'month');
  const prevSteps = buildSteps(p.previousFrom, p.previousTo, 'month');

  it('pairs step 1 with step 1 and omits an extra previous step from series', () => {
    expect(curSteps).toHaveLength(6);
    expect(prevSteps).toHaveLength(7);

    const curMap = new Map([
      [1, rollup({ tickets: 5, outsideTickets: 2 })],
      [6, rollup({ tickets: 3, outsideTickets: 0 })],
    ]);
    const prevMap = new Map([
      [1, rollup({ tickets: 4 })],
      [7, rollup({ tickets: 9 })],
    ]);

    const series = buildTicketSeries(
      'closed',
      curSteps,
      curMap,
      prevSteps,
      prevMap,
      5,
      true,
    );
    expect(series).toHaveLength(6);
    expect(series[0]).toMatchObject({
      from: '2026-03-01',
      to: '2026-04-01',
      value: 5,
      sample: 5,
      previous: 4,
      previousSample: 4,
      parts: { inHouse: 3, outside: 2 },
    });
    expect(series[5]).toMatchObject({
      value: 3,
      previous: 0,
      parts: { inHouse: 3, outside: 0 },
    });
  });

  it('splits spend parts only when showOutsideCosts is true', () => {
    const curMap = new Map([
      [
        1,
        rollup({
          tickets: 2,
          partsCost: 1000,
          labourCost: 500,
          outsideCost: 2500,
          totalCost: 4000,
        }),
      ],
    ]);
    const withShop = buildTicketSeries(
      'spend',
      curSteps.slice(0, 1),
      curMap,
      [],
      new Map(),
      5,
      true,
    );
    expect(withShop[0].parts).toEqual({
      parts: 1000,
      labour: 500,
      outside: 2500,
    });

    const noShop = buildTicketSeries(
      'spend',
      curSteps.slice(0, 1),
      curMap,
      [],
      new Map(),
      5,
      false,
    );
    expect(noShop[0].parts).toBeNull();
  });
});

describe('sortBreakdownRows and visibleNumberKeys', () => {
  const rows = [
    { name: 'Pulilan', value: null, sample: 2 },
    { name: 'Marikina', value: 75, sample: 8 },
    { name: 'Sta. Rosa', value: 90, sample: 10 },
  ];

  it('sorts worst first (highest for days/repeat/closed/spend, lowest for ontime/first/ai) with nulls last', () => {
    expect(sortBreakdownRows('repeat', rows).map((r) => r.name)).toEqual([
      'Sta. Rosa',
      'Marikina',
      'Pulilan',
    ]);
    expect(sortBreakdownRows('ontime', rows).map((r) => r.name)).toEqual([
      'Marikina',
      'Sta. Rosa',
      'Pulilan',
    ]);
  });

  it('filters visible keys by cost permission and AI switch', () => {
    expect(visibleNumberKeys({ showCosts: true, aiEnabled: true })).toEqual([
      'closed',
      'days',
      'ontime',
      'spend',
      'repeat',
      'first',
      'replaced',
      'ai',
    ]);
    expect(visibleNumberKeys({ showCosts: false, aiEnabled: false })).toEqual([
      'closed',
      'days',
      'ontime',
      'repeat',
      'first',
      'replaced',
    ]);
  });
});
