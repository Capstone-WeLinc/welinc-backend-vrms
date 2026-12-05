import { assertUnderDailyLimit, manilaMidnight } from './ai-daily-limit';

// covers: spec 0042 AC-4

const client = (used: number) => {
  const count = jest.fn().mockResolvedValue(used);
  return { count, db: { aiCall: { count } } as never };
};

describe('the daily manual run limit', () => {
  // 00:30 on Dec 7 in Manila is 16:30 on Dec 6 in UTC
  const now = new Date('2026-12-06T16:30:00Z');

  it('starts the day at Manila midnight', () => {
    expect(manilaMidnight(now).toISOString()).toBe('2026-12-06T16:00:00.000Z');
    expect(manilaMidnight(new Date('2026-12-06T15:59:59Z')).toISOString()).toBe(
      '2026-12-05T16:00:00.000Z',
    );
  });

  it('counts only the person’s OK manual runs and drafts since then', async () => {
    const { db, count } = client(29);
    await assertUnderDailyLimit(db, 'user-1', 30, now);
    expect(count).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        trigger: 'MANUAL',
        result: 'OK',
        feature: { in: ['SUGGEST', 'DRAFT'] },
        createdAt: { gte: manilaMidnight(now) },
      },
    });
  });

  it('refuses the 31st run until the next Manila midnight', async () => {
    await expect(
      assertUnderDailyLimit(client(30).db, 'user-1', 30, now),
    ).rejects.toMatchObject({
      status: 429,
      response: { code: 'AI_RATE_LIMITED', retryAfterSeconds: 23.5 * 3600 },
    });
  });
});
