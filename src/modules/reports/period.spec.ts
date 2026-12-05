import { BadRequestException } from '@nestjs/common';
import { resolvePeriod } from './period';

// Friday 5 Dec 2026, 14:00 Manila
const now = new Date('2026-12-05T06:00:00Z');
const iso = (p: { from: Date; to: Date }) => [
  p.from.toISOString(),
  p.to.toISOString(),
];

describe('resolvePeriod (AC-14, Manila)', () => {
  it('today and yesterday', () => {
    expect(iso(resolvePeriod('today', undefined, undefined, now))).toEqual([
      '2026-12-04T16:00:00.000Z',
      '2026-12-05T16:00:00.000Z',
    ]);
    expect(iso(resolvePeriod('yesterday', undefined, undefined, now))).toEqual([
      '2026-12-03T16:00:00.000Z',
      '2026-12-04T16:00:00.000Z',
    ]);
  });

  it('weeks run Monday to Monday', () => {
    expect(iso(resolvePeriod('this_week', undefined, undefined, now))).toEqual([
      '2026-11-29T16:00:00.000Z',
      '2026-12-06T16:00:00.000Z',
    ]);
    expect(iso(resolvePeriod('last_week', undefined, undefined, now))).toEqual([
      '2026-11-22T16:00:00.000Z',
      '2026-11-29T16:00:00.000Z',
    ]);
  });

  it('months and years', () => {
    expect(iso(resolvePeriod('this_month', undefined, undefined, now))).toEqual(
      ['2026-11-30T16:00:00.000Z', '2026-12-31T16:00:00.000Z'],
    );
    expect(iso(resolvePeriod('last_month', undefined, undefined, now))).toEqual(
      ['2026-10-31T16:00:00.000Z', '2026-11-30T16:00:00.000Z'],
    );
    expect(iso(resolvePeriod('this_year', undefined, undefined, now))).toEqual([
      '2026-12-31T16:00:00.000Z'.replace('2026-12-31', '2025-12-31'),
      '2026-12-31T16:00:00.000Z',
    ]);
    expect(iso(resolvePeriod('last_year', undefined, undefined, now))[1]).toBe(
      '2025-12-31T16:00:00.000Z',
    );
  });

  it('uses the Manila day, not the UTC day, near midnight', () => {
    // 00:30 on 6 Dec in Manila is still 5 Dec in UTC
    const late = new Date('2026-12-05T16:30:00Z');
    expect(
      resolvePeriod('today', undefined, undefined, late).from.toISOString(),
    ).toBe('2026-12-05T16:00:00.000Z');
  });

  it('January looks back into the previous year', () => {
    const jan = new Date('2027-01-10T06:00:00Z');
    expect(iso(resolvePeriod('last_month', undefined, undefined, jan))).toEqual(
      ['2026-11-30T16:00:00.000Z', '2026-12-31T16:00:00.000Z'],
    );
  });

  it('custom takes both dates', () => {
    expect(
      iso(resolvePeriod('custom', '2026-11-01', '2026-12-01', now)),
    ).toEqual(['2026-10-31T16:00:00.000Z', '2026-11-30T16:00:00.000Z']);
  });

  it.each([
    ['2026-11-01', undefined],
    [undefined, '2026-11-01'],
    ['2026-12-01', '2026-12-01'],
    ['2026-12-02', '2026-12-01'],
    ['2026-02-31', '2026-03-05'],
    ['2020-01-01', '2026-01-01'],
    ['nope', '2026-01-01'],
  ])('custom %s to %s answers BAD_PERIOD', (from, to) => {
    let error: unknown;
    try {
      resolvePeriod('custom', from, to, now);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toMatchObject({
      code: 'BAD_PERIOD',
    });
  });
});
