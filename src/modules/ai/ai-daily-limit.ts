import { Prisma } from '@prisma/client';
import { AiDailyLimitException } from './ai-errors';

const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The last Manila midnight at or before `now`. Manila has no daylight saving. */
export function manilaMidnight(now: Date): Date {
  const wall = now.getTime() + MANILA_OFFSET_MS;
  return new Date(wall - (wall % DAY_MS) - MANILA_OFFSET_MS);
}

/**
 * Spec 0042, AC-4: manual runs (Suggest again, Suggest for all issues, Draft with AI) per person
 * per Manila day. Only runs that came back OK count; hints, search and background never do.
 */
export async function assertUnderDailyLimit(
  client: Pick<Prisma.TransactionClient, 'aiCall'>,
  userId: string,
  limit: number,
  now = new Date(),
): Promise<void> {
  const since = manilaMidnight(now);
  const used = await client.aiCall.count({
    where: {
      userId,
      trigger: 'MANUAL',
      result: 'OK',
      feature: { in: ['SUGGEST', 'DRAFT'] },
      createdAt: { gte: since },
    },
  });
  if (used < limit) return;
  throw new AiDailyLimitException(
    Math.ceil((since.getTime() + DAY_MS - now.getTime()) / 1000),
  );
}
