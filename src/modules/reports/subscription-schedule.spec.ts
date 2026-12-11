import {
  coveredPeriod,
  coversFor,
  nextSlot,
  periodLabel,
} from './subscription-schedule';

// covers: spec 0041 AC-36 and AC-39. Times are UTC; 07:00 Manila is 23:00 the day before.

const d = (iso: string) => new Date(iso);
const span = (p: { from: Date; to: Date }) => [
  p.from.toISOString(),
  p.to.toISOString(),
];

describe('subscription schedule', () => {
  // Saturday 5 December 2026, 08:00 Manila
  const now = d('2026-12-05T00:00:00Z');

  it('gives the next slot of each cadence', () => {
    expect(nextSlot('DAILY', 7, now)).toEqual(d('2026-12-05T23:00:00Z'));
    expect(nextSlot('WEEKLY', 7, now)).toEqual(d('2026-12-06T23:00:00Z'));
    expect(nextSlot('MONTHLY', 7, now)).toEqual(d('2026-12-31T23:00:00Z'));
    expect(nextSlot('YEARLY', 7, now)).toEqual(d('2026-12-31T23:00:00Z'));
  });

  it("uses today's slot when its hour is still ahead", () => {
    expect(nextSlot('DAILY', 9, now)).toEqual(d('2026-12-05T01:00:00Z'));
  });

  it('covers the previous week, month and year', () => {
    expect(span(coveredPeriod('WEEKLY', 7, now))).toEqual([
      '2026-11-22T16:00:00.000Z',
      '2026-11-29T16:00:00.000Z',
    ]);
    expect(span(coveredPeriod('MONTHLY', 7, now))).toEqual([
      '2026-10-31T16:00:00.000Z',
      '2026-11-30T16:00:00.000Z',
    ]);
    expect(span(coveredPeriod('YEARLY', 7, now))).toEqual([
      '2024-12-31T16:00:00.000Z',
      '2025-12-31T16:00:00.000Z',
    ]);
  });

  it('before the hour, the latest passed slot is the earlier one', () => {
    // 1 December, 06:00 Manila: November's report has not been due yet
    expect(
      span(coveredPeriod('MONTHLY', 7, d('2026-11-30T22:00:00Z'))),
    ).toEqual(['2026-09-30T16:00:00.000Z', '2026-10-31T16:00:00.000Z']);
  });
});

describe('periodLabel (spec 0041, email subject)', () => {
  it('reads the covered period in words, Manila time', () => {
    const now = d('2026-12-05T00:00:00Z');
    expect(
      periodLabel(
        'MONTHLY',
        coveredPeriod('MONTHLY', 7, d('2026-12-01T01:00:00Z')),
        now,
      ),
    ).toBe('Nov 2026');
    expect(
      periodLabel(
        'WEEKLY',
        coveredPeriod('WEEKLY', 7, d('2026-12-05T01:00:00Z')),
        now,
      ),
    ).toBe('23 Nov to 29 Nov');
    expect(
      periodLabel(
        'DAILY',
        coveredPeriod('DAILY', 7, d('2026-12-05T01:00:00Z')),
        now,
      ),
    ).toBe('Sat 5 Dec');
    expect(
      periodLabel(
        'YEARLY',
        coveredPeriod('YEARLY', 7, d('2027-01-01T01:00:00Z')),
        now,
      ),
    ).toBe('2026');
  });

  it('uses the send day for a snapshot report', () => {
    expect(periodLabel('DAILY', null, d('2026-12-04T23:30:00Z'))).toBe(
      'Sat 5 Dec',
    );
  });
});

describe('coversFor', () => {
  it('names the past period for a dated report', () => {
    expect(coversFor('closed', 'WEEKLY')).toBe('Covers the previous week');
    expect(coversFor('created', 'DAILY')).toBeNull();
  });

  it('has no period for a snapshot report, whatever the cadence', () => {
    expect(coversFor('none', 'WEEKLY')).toBeNull();
    expect(coversFor('none', 'MONTHLY')).toBeNull();
  });
});
