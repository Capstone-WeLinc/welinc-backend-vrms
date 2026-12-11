import {
  coveredPeriod,
  coversFor,
  LAST_DAY_OF_MONTH,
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

describe('schedule choices (QA, Dec 2026)', () => {
  // Saturday 5 December 2026, 08:00 Manila
  const now = d('2026-12-05T00:00:00Z');
  const WEEKDAYS = [1, 2, 3, 4, 5];

  it('sends daily on weekdays only, skipping the weekend', () => {
    // Sat → Mon 7 Dec 07:00 Manila
    expect(nextSlot('DAILY', 7, now, { days: WEEKDAYS })).toEqual(
      d('2026-12-06T23:00:00Z'),
    );
    // A weekday slot still ahead today is used
    const friday = d('2026-12-04T00:00:00Z');
    expect(nextSlot('DAILY', 9, friday, { days: WEEKDAYS })).toEqual(
      d('2026-12-04T01:00:00Z'),
    );
  });

  it('sends weekly on each picked day, covering the days since the previous send', () => {
    const monThu = { days: [1, 4] };
    // Sat 5 Dec → Mon 7 Dec
    expect(nextSlot('WEEKLY', 7, now, monThu)).toEqual(
      d('2026-12-06T23:00:00Z'),
    );
    // Thu 10 Dec 08:00: the latest send was Thu 07:00, the one before Mon 7 Dec
    expect(
      span(coveredPeriod('WEEKLY', 7, d('2026-12-10T00:00:00Z'), monThu)),
    ).toEqual(['2026-12-06T16:00:00.000Z', '2026-12-09T16:00:00.000Z']);
    // Then Mon 14 Dec covers Thu 10 to Sun 13
    expect(
      span(coveredPeriod('WEEKLY', 7, d('2026-12-14T00:00:00Z'), monThu)),
    ).toEqual(['2026-12-09T16:00:00.000Z', '2026-12-13T16:00:00.000Z']);
  });

  it('sends monthly on a picked day, covering the month before it', () => {
    expect(nextSlot('MONTHLY', 7, now, { monthDay: 15 })).toEqual(
      d('2026-12-14T23:00:00Z'),
    );
    expect(span(coveredPeriod('MONTHLY', 7, now, { monthDay: 15 }))).toEqual([
      '2026-10-14T16:00:00.000Z',
      '2026-11-14T16:00:00.000Z',
    ]);
  });

  it('sends on the last day of each month, whatever its length', () => {
    const last = { monthDay: LAST_DAY_OF_MONTH };
    expect(nextSlot('MONTHLY', 7, now, last)).toEqual(
      d('2026-12-30T23:00:00Z'),
    );
    // After 31 Jan 2027 comes 28 Feb 2027, then 31 Mar
    expect(nextSlot('MONTHLY', 7, d('2027-01-31T00:00:00Z'), last)).toEqual(
      d('2027-02-27T23:00:00Z'),
    );
    expect(nextSlot('MONTHLY', 7, d('2027-02-28T00:00:00Z'), last)).toEqual(
      d('2027-03-30T23:00:00Z'),
    );
    // A leap year has 29 February
    expect(nextSlot('MONTHLY', 7, d('2028-02-01T00:00:00Z'), last)).toEqual(
      d('2028-02-28T23:00:00Z'),
    );
    // Sent on 31 Mar 2027, it covers 28 Feb to 30 Mar
    expect(
      span(coveredPeriod('MONTHLY', 7, d('2027-03-31T00:00:00Z'), last)),
    ).toEqual(['2027-02-27T16:00:00.000Z', '2027-03-30T16:00:00.000Z']);
  });

  it('sends at its own time, minutes included', () => {
    // 17:30 Manila is 09:30Z
    expect(nextSlot('DAILY', 7, now, { minute: 17 * 60 + 30 })).toEqual(
      d('2026-12-05T09:30:00Z'),
    );
    // 00:15 Manila is the day before in UTC
    expect(nextSlot('WEEKLY', 7, now, { minute: 15 })).toEqual(
      d('2026-12-06T16:15:00Z'),
    );
  });

  it('keeps 07:00 Manila at 23:00 UTC all year: no daylight saving', () => {
    for (const iso of [
      '2026-03-07T00:00:00Z',
      '2026-07-04T00:00:00Z',
      '2026-10-31T00:00:00Z',
    ]) {
      expect(nextSlot('DAILY', 7, d(iso)).toISOString().slice(11)).toBe(
        '23:00:00.000Z',
      );
    }
  });

  it('rolls over the year end', () => {
    const newYearsEve = d('2026-12-31T00:00:00Z'); // Thu 31 Dec 08:00 Manila
    expect(nextSlot('DAILY', 7, newYearsEve, { days: WEEKDAYS })).toEqual(
      d('2026-12-31T23:00:00Z'),
    );
    expect(nextSlot('MONTHLY', 7, newYearsEve, { monthDay: 28 })).toEqual(
      d('2027-01-27T23:00:00Z'),
    );
  });

  it('says what a custom schedule covers', () => {
    expect(coversFor('closed', 'WEEKLY', { days: [1] })).toBe(
      'Covers the previous week',
    );
    expect(coversFor('closed', 'WEEKLY', { days: [1, 4] })).toBe(
      'Covers the days since the previous send',
    );
    expect(coversFor('closed', 'MONTHLY', { monthDay: 1 })).toBe(
      'Covers the previous month',
    );
    expect(coversFor('closed', 'MONTHLY', { monthDay: 15 })).toBe(
      'Covers the days since the previous send',
    );
    expect(coversFor('none', 'WEEKLY', { days: [1, 4] })).toBeNull();
  });
});
