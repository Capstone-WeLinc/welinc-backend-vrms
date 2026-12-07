import { funnel, periodTrend } from './knowledge-usage';
import type { Use } from './knowledge-headline';

const use = (over: Partial<Use>): Use => ({
  entryId: 'e',
  issueId: 'i',
  ticketId: 't',
  closedAt: new Date('2026-11-10T00:00:00Z'),
  followed: true,
  returned: false,
  repeated: false,
  ...over,
});

describe('periodTrend (spec 0044 AC-17)', () => {
  const day = (d: string) => new Date(`${d}T04:00:00Z`);

  it('shows every day of a 30 day period, zeros included', () => {
    const t = periodTrend(
      [
        use({ closedAt: day('2026-11-10') }),
        use({ closedAt: day('2026-11-10'), returned: true }),
      ],
      new Date('2026-11-06T16:00:00Z'), // Nov 7 in Manila
      null,
      new Date('2026-12-06T04:00:00Z'),
    );
    expect(t.bucket).toBe('day');
    expect(t.rows).toHaveLength(30);
    expect(t.rows[0].start).toBe('2026-11-07');
    expect(t.rows.find((r) => r.start === '2026-11-10')).toMatchObject({
      uses: 2,
      fixedFirstTime: 1,
      cameBack: 1,
    });
  });

  it('uses Monday weeks for about three months', () => {
    const t = periodTrend(
      [use({ closedAt: day('2026-11-12') })], // a Thursday
      new Date('2026-09-06T16:00:00Z'),
      null,
      new Date('2026-12-06T04:00:00Z'),
    );
    expect(t.bucket).toBe('week');
    expect(t.rows.find((r) => r.uses === 1)?.start).toBe('2026-11-09');
  });

  it('uses months for a year and starts all time at the first use', () => {
    const t = periodTrend(
      [
        use({ closedAt: day('2025-10-02') }),
        use({ closedAt: day('2026-11-12') }),
      ],
      null,
      null,
      new Date('2026-12-06T04:00:00Z'),
    );
    expect(t.bucket).toBe('month');
    expect(t.rows[0].start).toBe('2025-10-01');
    expect(t.rows.at(-1)?.month).toBe('2026-12');
  });

  it('puts a late night close on the Manila day and leaves out unfollowed uses', () => {
    // 23:30 UTC on Oct 31 is Nov 1 in Manila
    const t = periodTrend(
      [
        use({ closedAt: new Date('2026-10-31T23:30:00Z') }),
        use({ followed: false }),
      ],
      new Date('2026-10-31T16:00:00Z'),
      new Date('2026-11-02T16:00:00Z'),
    );
    expect(t.rows.map((r) => [r.start, r.uses])).toEqual([
      ['2026-11-01', 1],
      ['2026-11-02', 0],
    ]);
  });

  it('counts a repeat link as came back', () => {
    const t = periodTrend(
      [use({ repeated: true }), use({})],
      new Date('2026-11-09T16:00:00Z'),
      new Date('2026-11-10T16:00:00Z'),
    );
    expect(t.rows).toEqual([
      {
        start: '2026-11-10',
        month: '2026-11',
        uses: 2,
        fixedFirstTime: 1,
        cameBack: 1,
      },
    ]);
  });
});

describe('the funnel', () => {
  it('walks suggested to fixed first time', () => {
    const offers = [
      { outcome: 'PICKED' },
      { outcome: 'PICKED' },
      { outcome: 'SKIPPED' },
    ] as Parameters<typeof funnel>[0];
    const f = funnel(offers, [
      use({}),
      use({ returned: true }),
      use({ followed: false }),
    ]);
    expect(f).toEqual({
      suggested: 3,
      picked: 2,
      skipped: 1,
      followedToEnd: 2,
      stoppedEarly: 1,
      fixedFirstTime: 1,
      cameBack: 1,
    });
  });
});
