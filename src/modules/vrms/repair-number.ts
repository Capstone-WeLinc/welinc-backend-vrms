import { Prisma } from '@prisma/client';

/** A unique violation on the repair number column (Prisma P2002), however the driver words it. */
export function isRepairNumberCollision(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return (
    error.code === 'P2002' &&
    /repair_?number/i.test(JSON.stringify(error.meta ?? {}))
  );
}

export function generateRepairNumber(): string {
  const now = new Date();
  const date = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('');
  const suffix = Math.random().toString(36).slice(-4).toUpperCase();
  return `REP-${date}-${suffix}`;
}
