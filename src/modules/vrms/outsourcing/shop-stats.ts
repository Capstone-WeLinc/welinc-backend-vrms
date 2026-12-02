import type { OutsourcedJobState } from '@prisma/client';

// Spec 0038, 0001 AC-10: the numbers each outside shop gets in VRMS, worked out from its jobs.
// Pure, so the rules are tested without a database.

export const SHOP_PERIODS = ['month', 'quarter', 'year', 'all'] as const;
export type ShopPeriod = (typeof SHOP_PERIODS)[number];

/** Asia/Manila has no daylight saving: a fixed +08:00. */
const MANILA_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;

/**
 * The start of a period in Manila calendar terms: this month, the last 3 months (this month and
 * the two before it), this year, or null for all time.
 */
export function periodStart(period: ShopPeriod, now: Date): Date | null {
  if (period === 'all') return null;
  const local = new Date(now.getTime() + MANILA_OFFSET_MS);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const start =
    period === 'year'
      ? Date.UTC(year, 0, 1)
      : Date.UTC(year, period === 'quarter' ? month - 2 : month, 1);
  return new Date(start - MANILA_OFFSET_MS);
}

export type StatJob = {
  vmmsProviderId: string;
  shopName: string;
  state: OutsourcedJobState;
  sentAt: Date;
  expectedAt: Date;
  returnedAt: Date | null;
  finalCost: unknown;
  returnedCount: number;
};

export type ShopNumbers = {
  jobsSent: number;
  atShopNow: number;
  closedJobs: number;
  avgDaysAtShop: number | null;
  avgDaysPromised: number | null;
  onTimeShare: number | null;
  spend: number;
  sentBack: number;
};

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * 0001 AC-10: per shop, counting jobs sent in the period (`from` null is all time). At the shop
 * now counts open jobs whenever they were sent. Averages and on time use closed jobs only, so a
 * shop with none answers null ("No returns yet").
 */
export function shopNumbers(
  jobs: readonly StatJob[],
  from: Date | null,
): Map<string, ShopNumbers & { name: string; lastSentAt: Date }> {
  const out = new Map<
    string,
    ShopNumbers & { name: string; lastSentAt: Date }
  >();
  const entry = (job: StatJob) => {
    let e = out.get(job.vmmsProviderId);
    if (!e) {
      e = {
        name: job.shopName,
        lastSentAt: job.sentAt,
        jobsSent: 0,
        atShopNow: 0,
        closedJobs: 0,
        avgDaysAtShop: null,
        avgDaysPromised: null,
        onTimeShare: null,
        spend: 0,
        sentBack: 0,
      };
      out.set(job.vmmsProviderId, e);
    }
    // The newest job's snapshot is the name a shop no longer listed in VMMS goes by
    if (job.sentAt > e.lastSentAt) {
      e.lastSentAt = job.sentAt;
      e.name = job.shopName;
    }
    return e;
  };
  const sums = new Map<
    string,
    { atShop: number; promised: number; onTime: number }
  >();
  for (const job of jobs) {
    const e = entry(job);
    if (job.state === 'AT_SHOP' || job.state === 'AWAITING_APPROVAL')
      e.atShopNow++;
    if (from && job.sentAt < from) continue;
    e.jobsSent++;
    e.sentBack += job.returnedCount;
    if (job.state !== 'CLOSED' || !job.returnedAt) continue;
    e.closedJobs++;
    e.spend = Math.round((e.spend + Number(job.finalCost ?? 0)) * 100) / 100;
    const s = sums.get(job.vmmsProviderId) ?? {
      atShop: 0,
      promised: 0,
      onTime: 0,
    };
    s.atShop += (job.returnedAt.getTime() - job.sentAt.getTime()) / DAY_MS;
    s.promised += (job.expectedAt.getTime() - job.sentAt.getTime()) / DAY_MS;
    if (job.returnedAt <= job.expectedAt) s.onTime++;
    sums.set(job.vmmsProviderId, s);
  }
  for (const [id, s] of sums) {
    const e = out.get(id)!;
    e.avgDaysAtShop = round1(s.atShop / e.closedJobs);
    e.avgDaysPromised = round1(s.promised / e.closedJobs);
    e.onTimeShare = Math.round((s.onTime / e.closedJobs) * 100) / 100;
  }
  return out;
}
