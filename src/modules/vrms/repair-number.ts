import { Prisma } from '@prisma/client';

/** A unique violation on the repair number column (Prisma P2002), however the driver words it. */
export function isRepairNumberCollision(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return (
    error.code === 'P2002' &&
    /repair_?number/i.test(JSON.stringify(error.meta ?? {}))
  );
}

const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;

/** The date in the number is the Manila day (UTC+8), whatever zone the server runs in. */
export function generateRepairNumber(now = new Date()): string {
  const manila = new Date(now.getTime() + MANILA_OFFSET_MS);
  const date = [
    manila.getUTCFullYear(),
    String(manila.getUTCMonth() + 1).padStart(2, '0'),
    String(manila.getUTCDate()).padStart(2, '0'),
  ].join('');
  const suffix = Math.random().toString(36).slice(-4).toUpperCase();
  return `REP-${date}-${suffix}`;
}
