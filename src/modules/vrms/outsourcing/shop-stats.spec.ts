import { periodStart, shopNumbers, type StatJob } from './shop-stats';

// covers: spec 0038, 0001 AC-10 (the per shop numbers and the Manila periods)

const DAY = 86_400_000;
const at = (iso: string) => new Date(iso);

describe('periodStart (Manila calendar)', () => {
  // 2026-12-01 02:00 in Manila is still Nov 30 in UTC
  const now = at('2026-11-30T18:00:00.000Z');

  it('starts this month, the last 3 months and this year at Manila midnight', () => {
    expect(periodStart('month', now)?.toISOString()).toBe(
      '2026-11-30T16:00:00.000Z',
    );
    expect(periodStart('quarter', now)?.toISOString()).toBe(
      '2026-09-30T16:00:00.000Z',
    );
    expect(periodStart('year', now)?.toISOString()).toBe(
      '2025-12-31T16:00:00.000Z',
    );
    expect(periodStart('all', now)).toBeNull();
  });
});

describe('shopNumbers (0001 AC-10)', () => {
  const sent = at('2026-11-10T00:00:00.000Z');
  const job = (over: Partial<StatJob>): StatJob => ({
    vmmsProviderId: 's1',
    shopName: 'Pampanga Truck Care',
    state: 'CLOSED',
    sentAt: sent,
    expectedAt: new Date(sent.getTime() + 4 * DAY),
    returnedAt: new Date(sent.getTime() + 3 * DAY),
    finalCost: '8000.00',
    returnedCount: 0,
    ...over,
  });

  it('averages days against the promise and counts on time over closed jobs', () => {
    const n = shopNumbers(
      [
        job({}),
        job({
          returnedAt: new Date(sent.getTime() + 5 * DAY),
          finalCost: '12000.50',
          returnedCount: 1,
        }),
        job({ state: 'AT_SHOP', returnedAt: null, finalCost: null }),
      ],
      null,
    ).get('s1')!;
    expect(n).toMatchObject({
      jobsSent: 3,
      atShopNow: 1,
      closedJobs: 2,
      avgDaysAtShop: 4,
      avgDaysPromised: 4,
      onTimeShare: 0.5,
      spend: 20000.5,
      sentBack: 1,
    });
  });

  it('counts only jobs sent in the period, but every open job as at the shop now', () => {
    const from = at('2026-11-20T00:00:00.000Z');
    const n = shopNumbers(
      [job({}), job({ state: 'AT_SHOP', returnedAt: null })],
      from,
    ).get('s1')!;
    expect(n).toMatchObject({
      jobsSent: 0,
      atShopNow: 1,
      closedJobs: 0,
      avgDaysAtShop: null,
      onTimeShare: null,
    });
  });

  it('names a shop by its newest job snapshot', () => {
    const n = shopNumbers(
      [
        job({ shopName: 'Old name' }),
        job({ shopName: 'New name', sentAt: at('2026-11-12T00:00:00.000Z') }),
      ],
      null,
    ).get('s1')!;
    expect(n.name).toBe('New name');
  });
});
