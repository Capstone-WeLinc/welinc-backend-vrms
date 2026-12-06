import { monthlyTrend } from './knowledge-usage';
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
      { month: '2026-10', uses: 1, fixedFirstTime: 1 },
      { month: '2026-11', uses: 2, fixedFirstTime: 1 },
    ]);
  });

  it('leaves out a use where the guide was not followed', () => {
    expect(monthlyTrend([use({ followed: false })])).toEqual([]);
  });
});
