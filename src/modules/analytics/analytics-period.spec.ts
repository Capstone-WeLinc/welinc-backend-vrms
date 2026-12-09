import { BadRequestException } from '@nestjs/common';
import {
  buildSteps,
  formatManilaDay,
  pickBucket,
  resolveAnalyticsPeriod,
  stepBounds,
} from './analytics-period';

// Tuesday 8 Dec 2026, 14:00 Manila
const dec2026 = new Date('2026-12-08T06:00:00.000Z');

const stepRanges = (steps: { from: Date; to: Date }[]) =>
  steps.map((s) => [formatManilaDay(s.from), formatManilaDay(s.to)]);

describe('resolveAnalyticsPeriod (spec 0043, AC-3, Asia/Manila)', () => {
  it('defaults to last_6_months: whole calendar months ending with last month', () => {
    const p = resolveAnalyticsPeriod(undefined, undefined, undefined, dec2026);
    expect(p.range).toEqual({
      from: '2026-06-01',
      to: '2026-12-01',
      previousFrom: '2025-12-01',
      previousTo: '2026-06-01',
    });
    expect(p.from.toISOString()).toBe('2026-05-31T16:00:00.000Z');
    expect(p.to.toISOString()).toBe('2026-11-30T16:00:00.000Z');
  });

  it('resolves last_month, last_3_months and last_12_months', () => {
    expect(
      resolveAnalyticsPeriod('last_month', undefined, undefined, dec2026).range,
    ).toEqual({
      from: '2026-11-01',
      to: '2026-12-01',
      previousFrom: '2026-10-01',
      previousTo: '2026-11-01',
    });
    expect(
      resolveAnalyticsPeriod('last_3_months', undefined, undefined, dec2026)
        .range,
    ).toEqual({
      from: '2026-09-01',
      to: '2026-12-01',
      previousFrom: '2026-06-01',
      previousTo: '2026-09-01',
    });
    expect(
      resolveAnalyticsPeriod('last_12_months', undefined, undefined, dec2026)
        .range,
    ).toEqual({
      from: '2025-12-01',
      to: '2026-12-01',
      previousFrom: '2024-12-01',
      previousTo: '2025-12-01',
    });
  });

  it('handles January: Last month is December of the previous year', () => {
    // 00:30 on 1 Jan 2027 in Manila is still 31 Dec 2026 in UTC
    const janManila = new Date('2026-12-31T16:30:00.000Z');
    expect(
      resolveAnalyticsPeriod('last_month', undefined, undefined, janManila)
        .range,
    ).toEqual({
      from: '2026-12-01',
      to: '2027-01-01',
      previousFrom: '2026-11-01',
      previousTo: '2026-12-01',
    });
    expect(
      resolveAnalyticsPeriod('last_6_months', undefined, undefined, janManila)
        .range,
    ).toEqual({
      from: '2026-07-01',
      to: '2027-01-01',
      previousFrom: '2026-01-01',
      previousTo: '2026-07-01',
    });
  });

  it('handles this_year and leap days cleanly', () => {
    expect(
      resolveAnalyticsPeriod('this_year', undefined, undefined, dec2026).range,
    ).toEqual({
      from: '2026-01-01',
      to: '2026-12-09',
      previousFrom: '2025-01-01',
      previousTo: '2025-12-09',
    });

    // Leap day: 29 Feb 2028 in Manila compares with Jan 1 to Feb 28 of 2027
    const leapDay = new Date('2028-02-29T04:00:00.000Z');
    expect(
      resolveAnalyticsPeriod('this_year', undefined, undefined, leapDay).range,
    ).toEqual({
      from: '2028-01-01',
      to: '2028-03-01',
      previousFrom: '2027-01-01',
      previousTo: '2027-03-01',
    });

    // March in a leap year: last_month covers all 29 days of February
    const marLeap = new Date('2028-03-10T04:00:00.000Z');
    const feb = resolveAnalyticsPeriod(
      'last_month',
      undefined,
      undefined,
      marLeap,
    );
    expect(feb.range).toEqual({
      from: '2028-02-01',
      to: '2028-03-01',
      previousFrom: '2028-01-01',
      previousTo: '2028-02-01',
    });
    expect((feb.to.getTime() - feb.from.getTime()) / 86_400_000).toBe(29);

    // Custom range on a real leap day works; non-leap Feb 29 fails
    expect(
      resolveAnalyticsPeriod('custom', '2028-02-29', '2028-03-01', marLeap)
        .range,
    ).toEqual({
      from: '2028-02-29',
      to: '2028-03-01',
      previousFrom: '2028-02-28',
      previousTo: '2028-02-29',
    });
    expect(() =>
      resolveAnalyticsPeriod('custom', '2027-02-29', '2027-03-01', marLeap),
    ).toThrow(BadRequestException);
  });

  it('handles a custom range ending today and cuts a to after today to the end of today', () => {
    // Today in Manila is 2026-12-08, so exclusive end of today is 2026-12-09
    expect(
      resolveAnalyticsPeriod('custom', '2026-12-01', '2026-12-09', dec2026)
        .range,
    ).toEqual({
      from: '2026-12-01',
      to: '2026-12-09',
      previousFrom: '2026-11-23',
      previousTo: '2026-12-01',
    });

    // `to` in the future is cut to the end of today (8 days: Dec 1..8)
    expect(
      resolveAnalyticsPeriod('custom', '2026-12-01', '2026-12-25', dec2026)
        .range,
    ).toEqual({
      from: '2026-12-01',
      to: '2026-12-09',
      previousFrom: '2026-11-23',
      previousTo: '2026-12-01',
    });

    // `from` equal to today is a 1-day range covering today
    expect(
      resolveAnalyticsPeriod('custom', '2026-12-08', '2026-12-20', dec2026)
        .range,
    ).toEqual({
      from: '2026-12-08',
      to: '2026-12-09',
      previousFrom: '2026-12-07',
      previousTo: '2026-12-08',
    });
  });

  it.each([
    ['nope', undefined, undefined],
    ['custom', '2026-12-09', '2026-12-10'], // `from` after today
    ['custom', '2026-12-05', '2026-12-05'],
    ['custom', '2026-12-06', '2026-12-05'],
    ['custom', '2020-01-01', '2026-06-01'], // > 5 years
    ['custom', undefined, '2026-12-05'],
  ])('answers 400 BAD_PERIOD for (%s, %s, %s)', (period, from, to) => {
    let caught: unknown;
    try {
      resolveAnalyticsPeriod(period, from, to, dec2026);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).getResponse()).toMatchObject({
      code: 'BAD_PERIOD',
    });
  });
});

describe('pickBucket and buildSteps (spec 0043, Chart steps)', () => {
  it('uses days up to 14 days, weeks up to 100 days, and months above 100', () => {
    const d14 = resolveAnalyticsPeriod(
      'custom',
      '2026-11-01',
      '2026-11-15',
      dec2026,
    );
    expect(pickBucket('days', d14.from, d14.to)).toBe('day');
    expect(pickBucket('ontime', d14.from, d14.to)).toBe('day');
    expect(buildSteps(d14.from, d14.to, 'day')).toHaveLength(14);

    const d15 = resolveAnalyticsPeriod(
      'custom',
      '2026-11-01',
      '2026-11-16',
      dec2026,
    );
    expect(pickBucket('days', d15.from, d15.to)).toBe('week');

    const m6 = resolveAnalyticsPeriod(
      'last_6_months',
      undefined,
      undefined,
      dec2026,
    );
    expect(pickBucket('closed', m6.from, m6.to)).toBe('month');
    expect(stepRanges(buildSteps(m6.from, m6.to, 'month'))).toEqual([
      ['2026-06-01', '2026-07-01'],
      ['2026-07-01', '2026-08-01'],
      ['2026-08-01', '2026-09-01'],
      ['2026-09-01', '2026-10-01'],
      ['2026-10-01', '2026-11-01'],
      ['2026-11-01', '2026-12-01'],
    ]);
  });

  it('switches ontime, repeat, first and ai to months as soon as dates touch 3 calendar months', () => {
    // 35 days touching Jan, Feb and Mar
    const touch3 = resolveAnalyticsPeriod(
      'custom',
      '2026-01-30',
      '2026-03-06',
      dec2026,
    );
    for (const key of ['ontime', 'repeat', 'first', 'ai'] as const) {
      expect(pickBucket(key, touch3.from, touch3.to)).toBe('month');
    }
    for (const key of ['closed', 'days', 'spend'] as const) {
      expect(pickBucket(key, touch3.from, touch3.to)).toBe('week');
    }
    expect(stepRanges(buildSteps(touch3.from, touch3.to, 'month'))).toEqual([
      ['2026-01-30', '2026-02-01'],
      ['2026-02-01', '2026-03-01'],
      ['2026-03-01', '2026-03-06'],
    ]);
  });

  it('starts weeks at from and merges a last piece shorter than 4 days into the week before it', () => {
    // 30 days (Nov 1..Dec 1): 7 + 7 + 7 + (7 + 2) = 4 steps, last step is 9 days
    const nov = resolveAnalyticsPeriod(
      'last_month',
      undefined,
      undefined,
      dec2026,
    );
    const novSteps = buildSteps(nov.from, nov.to, 'week');
    expect(stepRanges(novSteps)).toEqual([
      ['2026-11-01', '2026-11-08'],
      ['2026-11-08', '2026-11-15'],
      ['2026-11-15', '2026-11-22'],
      ['2026-11-22', '2026-12-01'],
    ]);
    expect(stepBounds(novSteps)).toHaveLength(5);

    // 17 days (7 + 7 + 3): 3 < 4 so the 3-day tail joins the second week
    const d17 = resolveAnalyticsPeriod(
      'custom',
      '2026-11-01',
      '2026-11-18',
      dec2026,
    );
    expect(stepRanges(buildSteps(d17.from, d17.to, 'week'))).toEqual([
      ['2026-11-01', '2026-11-08'],
      ['2026-11-08', '2026-11-18'],
    ]);

    // 18 days (7 + 7 + 4): 4 >= 4 so the 4-day tail stays its own step
    const d18 = resolveAnalyticsPeriod(
      'custom',
      '2026-11-01',
      '2026-11-19',
      dec2026,
    );
    expect(stepRanges(buildSteps(d18.from, d18.to, 'week'))).toEqual([
      ['2026-11-01', '2026-11-08'],
      ['2026-11-08', '2026-11-15'],
      ['2026-11-15', '2026-11-19'],
    ]);
  });
});
