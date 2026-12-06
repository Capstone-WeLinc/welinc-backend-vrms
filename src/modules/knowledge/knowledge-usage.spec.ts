import { funnel, monthlyTrend } from './knowledge-usage';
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

describe('monthlyTrend (spec 0044 AC-17)', () => {
  it('counts uses and fixed first time per month, oldest first', () => {
    const trend = monthlyTrend([
      use({ closedAt: new Date('2026-11-10T00:00:00Z') }),
      use({ closedAt: new Date('2026-11-12T00:00:00Z'), returned: true }),
      use({ closedAt: new Date('2026-10-02T00:00:00Z') }),
    ]);
    expect(trend).toEqual([
      { month: '2026-10', uses: 1, fixedFirstTime: 1, cameBack: 0 },
      { month: '2026-11', uses: 2, fixedFirstTime: 1, cameBack: 1 },
    ]);
  });

  it('leaves out a use where the guide was not followed', () => {
    expect(monthlyTrend([use({ followed: false })])).toEqual([]);
  });
});

describe('monthlyTrend months and the funnel', () => {
  it('puts a late night close in the Manila month', () => {
    // 23:30 UTC on Oct 31 is Nov 1 in Manila
    const t = monthlyTrend([
      use({ closedAt: new Date('2026-10-31T23:30:00Z') }),
    ]);
    expect(t.map((m) => m.month)).toEqual(['2026-11']);
  });

  it('counts a repeat link as came back', () => {
    const t = monthlyTrend([use({ repeated: true }), use({})]);
    expect(t).toEqual([
      { month: '2026-11', uses: 2, fixedFirstTime: 1, cameBack: 1 },
    ]);
  });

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
