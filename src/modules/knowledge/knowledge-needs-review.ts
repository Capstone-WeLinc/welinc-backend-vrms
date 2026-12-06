import {
  FeedbackKind,
  FixFeedbackReason,
  OfferOutcome,
  Prisma,
} from '@prisma/client';
import type { SettingsService } from '../../settings/settings.service';
import { counted, headline, loadUses, Use } from './knowledge-headline';

// Spec 0044, AC-27: why a published guide needs review. Worked out when shown, never stored; the
// library filter, the guide page and the review list all read this.

export type ReviewCode =
  | 'UNSAFE'
  | 'REVIEW_DATE'
  | 'LOW_RATE'
  | 'OFTEN_SKIPPED'
  | 'REASON'
  | 'RETIRED_TRUCKS';

export type ReviewReason = {
  code: ReviewCode;
  text: string;
  count: number;
  /** When the reason began, for the review list's age. */
  since: Date;
  reason?: FixFeedbackReason;
};

export type ReviewRules = {
  minUses: number;
  warnPercent: number;
  skipMinOffers: number;
  skipWarnPercent: number;
  reasonRepeat: number;
};

export const reviewRules = (settings: SettingsService): ReviewRules => ({
  minUses: settings.get('knowledge.rate_min_uses'),
  warnPercent: settings.get('knowledge.rate_warn_percent'),
  skipMinOffers: settings.get('knowledge.skip_min_offers'),
  skipWarnPercent: settings.get('knowledge.skip_warn_percent'),
  reasonRepeat: settings.get('knowledge.reason_repeat_count'),
});

export type ReviewFacts = {
  reviewBy: Date | null;
  /** The later of the current version's publish and the last Mark reviewed. */
  windowStart: Date;
  uses: Use[];
  offers: { outcome: OfferOutcome; resolvedAt: Date | null }[];
  openFeedback: {
    kind: FeedbackKind;
    reason: FixFeedbackReason;
    createdAt: Date;
  }[];
  hasTruckModels: boolean;
  pins: { retired: boolean }[];
};

const REASON_PHRASE: Record<FixFeedbackReason, string> = {
  WRONG_PROBLEM: "it's the wrong problem",
  STEPS_DIDNT_FIT: "the steps didn't fit",
  STEP_MISSING: 'a step is missing',
  WRONG_PARTS: 'the parts are wrong',
  TOO_VAGUE: "it's too vague",
  OUT_OF_DATE: "it's out of date",
  UNSAFE: "it's unsafe",
  OTHER: 'something else is wrong',
};

const DAY_MONTH = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Manila',
  day: 'numeric',
  month: 'short',
});
export const dayMonth = (d: Date) => DAY_MONTH.format(d);

export const isUnsafe = (f: {
  kind: FeedbackKind;
  reason: FixFeedbackReason;
}) => f.kind === FeedbackKind.FLAG && f.reason === FixFeedbackReason.UNSAFE;

const oldest = (dates: Date[]) =>
  new Date(Math.min(...dates.map((d) => d.getTime())));

export function needsReview(
  facts: ReviewFacts,
  rules: ReviewRules,
  now = new Date(),
): ReviewReason[] {
  const out: ReviewReason[] = [];
  const { windowStart } = facts;

  const unsafe = facts.openFeedback.filter(isUnsafe);
  if (unsafe.length > 0) {
    out.push({
      code: 'UNSAFE',
      text: 'Flagged unsafe',
      count: unsafe.length,
      since: oldest(unsafe.map((f) => f.createdAt)),
    });
  }

  if (facts.reviewBy && facts.reviewBy < now) {
    out.push({
      code: 'REVIEW_DATE',
      text: `Review date passed (${dayMonth(facts.reviewBy)})`,
      count: 1,
      since: facts.reviewBy,
    });
  }

  const recent = facts.uses.filter((u) => u.closedAt >= windowStart);
  const rate = headline(recent, rules.minUses);
  if (rate !== null && rate <= rules.warnPercent) {
    out.push({
      code: 'LOW_RATE',
      text: `Fixed first time dropped to ${rate}%`,
      count: recent.filter(counted).length,
      since: windowStart,
    });
  }

  const answered = facts.offers.filter(
    (o) =>
      o.resolvedAt &&
      o.resolvedAt >= windowStart &&
      (o.outcome === OfferOutcome.PICKED || o.outcome === OfferOutcome.SKIPPED),
  );
  const skipped = answered.filter((o) => o.outcome === OfferOutcome.SKIPPED);
  if (
    answered.length >= rules.skipMinOffers &&
    skipped.length * 100 >= rules.skipWarnPercent * answered.length
  ) {
    out.push({
      code: 'OFTEN_SKIPPED',
      text: 'Mechanics often skip this guide',
      count: skipped.length,
      since: windowStart,
    });
  }

  for (const reason of Object.values(FixFeedbackReason)) {
    if (reason === FixFeedbackReason.UNSAFE) continue;
    const rows = facts.openFeedback.filter((f) => f.reason === reason);
    if (rows.length < rules.reasonRepeat) continue;
    out.push({
      code: 'REASON',
      reason,
      text: `${rows.length} said ${REASON_PHRASE[reason]}`,
      count: rows.length,
      since: oldest(rows.map((r) => r.createdAt)),
    });
  }

  if (
    !facts.hasTruckModels &&
    facts.pins.length > 0 &&
    facts.pins.every((p) => p.retired)
  ) {
    out.push({
      code: 'RETIRED_TRUCKS',
      text: 'Applies only to retired trucks',
      count: facts.pins.length,
      since: windowStart,
    });
  }
  return out;
}

/** Needs review reasons for every published guide among `entryIds`. */
export async function loadNeedsReview(
  db: Prisma.TransactionClient,
  entryIds: string[],
  rules: ReviewRules,
  now = new Date(),
): Promise<Map<string, ReviewReason[]>> {
  const entries = await db.knowledgeEntry.findMany({
    where: { id: { in: entryIds }, version: { not: null }, status: 'ACTIVE' },
    select: {
      id: true,
      version: true,
      reviewBy: true,
      lastReviewedAt: true,
      versions: { select: { number: true, publishedAt: true } },
      truckModels: { select: { modelKey: true } },
      trucks: {
        select: { vehicle: { select: { isActive: true, deletedAt: true } } },
      },
      offers: { select: { outcome: true, resolvedAt: true } },
      feedback: {
        where: { handledAt: null },
        select: { kind: true, reason: true, createdAt: true },
      },
    },
  });
  const uses = await loadUses(
    db,
    entries.map((e) => e.id),
    null,
  );
  return new Map(
    entries.map((e) => {
      const published = e.versions.find((v) => v.number === e.version);
      const windowStart = new Date(
        Math.max(
          published?.publishedAt.getTime() ?? 0,
          e.lastReviewedAt?.getTime() ?? 0,
        ),
      );
      return [
        e.id,
        needsReview(
          {
            reviewBy: e.reviewBy,
            windowStart,
            uses: uses.get(e.id) ?? [],
            offers: e.offers,
            openFeedback: e.feedback,
            hasTruckModels: e.truckModels.length > 0,
            pins: e.trucks.map((t) => ({
              retired: !t.vehicle.isActive || t.vehicle.deletedAt !== null,
            })),
          },
          rules,
          now,
        ),
      ];
    }),
  );
}
