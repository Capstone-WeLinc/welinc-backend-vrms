import { KnowledgeEntryStatus, Prisma } from '@prisma/client';
import type { PrismaService } from '../../shared/prisma.service';
import type { SettingsService } from '../../settings/settings.service';
import { Applies, countTrucks, loadFleet } from './knowledge-applies';
import {
  daysAgo,
  headline,
  headlineCounts,
  loadUses,
} from './knowledge-headline';
import {
  loadNeedsReview,
  ReviewReason,
  reviewRules,
} from './knowledge-needs-review';
import { loadStats } from './knowledge-stats';

// Spec 0044, AC-7 and AC-13: what one guide reads as in a list. The library, the search, the
// ticket's matches and the phone all show these rows.

const SELECT = {
  id: true,
  name: true,
  status: true,
  version: true,
  symptoms: true,
  estimatedHours: true,
  updatedAt: true,
  category: { select: { id: true, name: true } },
  component: { select: { id: true, name: true } },
  parts: { orderBy: { position: 'asc' }, select: { name: true } },
  truckModels: {
    orderBy: { label: 'asc' },
    select: { makeKey: true, modelKey: true, label: true },
  },
  trucks: {
    select: {
      vehicle: {
        select: {
          id: true,
          plateNumber: true,
          make: true,
          model: true,
          isActive: true,
          deletedAt: true,
        },
      },
    },
  },
  draft: { select: { updatedAt: true } },
} satisfies Prisma.KnowledgeEntrySelect;

export type RowFacts = Awaited<ReturnType<typeof loadRowFacts>>[number];

export async function loadRowFacts(
  prisma: PrismaService,
  settings: SettingsService,
  where: Prisma.KnowledgeEntryWhereInput,
  editor: boolean,
) {
  const entries = await prisma.knowledgeEntry.findMany({
    where,
    select: SELECT,
  });
  const ids = entries.map((e) => e.id);
  const [stats, uses, review, fleet] = await Promise.all([
    loadStats(
      prisma,
      ids,
      settings.get('knowledge.min_samples'),
      settings.get('timelog.entered_gap_flag_percent'),
    ),
    // AC-20: the headline and Most used both read the last 12 months
    loadUses(prisma, ids, daysAgo(365)),
    editor
      ? loadNeedsReview(prisma, ids, reviewRules(settings))
      : new Map<string, ReviewReason[]>(),
    loadFleet(prisma),
  ]);
  const repeatWindowDays = settings.get('knowledge.repeat_window_days');
  const minUses = settings.get('knowledge.rate_min_uses');
  return entries.map((e) => {
    const applies: Applies = {
      models: e.truckModels,
      pins: e.trucks.map(({ vehicle: v }) => ({
        vehicleId: v.id,
        plate: v.plateNumber,
        make: v.make,
        model: v.model,
        retired: !v.isActive || v.deletedAt !== null,
      })),
    };
    const own = uses.get(e.id) ?? [];
    return {
      entry: e,
      applies,
      stats: stats.get(e.id)!,
      uses: own.length,
      headline: headline(own, minUses),
      ...headlineCounts(own),
      repeatWindowDays,
      trucks: countTrucks(applies, fleet),
      review: review.get(e.id) ?? [],
    };
  });
}

const firstSentence = (text: string) =>
  /^.*?[.!?](\s|$)/s.exec(text)?.[0].trim() ?? text;

export function rowView(f: RowFacts, editor: boolean) {
  const { entry: e } = f;
  const estimated = e.estimatedHours == null ? null : Number(e.estimatedHours);
  return {
    id: e.id,
    name: e.name,
    status: e.status,
    version: e.version,
    category: e.category,
    component: e.component,
    appliesTo: {
      models: f.applies.models.map((m) => m.label),
      // A retired pin is left out of the row (AC-43)
      plates: f.applies.pins.filter((p) => !p.retired).map((p) => p.plate),
      trucks: f.trucks,
    },
    fixedFirstTime: f.headline,
    fixedFirstTimeCount: f.fixedFirstTimeCount,
    ratedUses: f.ratedUses,
    repeatWindowDays: f.repeatWindowDays,
    usualHours: f.stats.typicalHours ?? estimated,
    symptom: firstSentence(e.symptoms),
    partNames: e.parts.map((p) => p.name),
    updatedAt: e.updatedAt,
    ...(editor
      ? {
          needsReview: f.review[0]?.text ?? null,
          needsReviewReasons: f.review,
          hasDraft: e.draft !== null,
        }
      : {}),
    // Spec 0007's fields, still read by the old screens
    symptoms: e.symptoms,
    estimatedHours: estimated,
    seenCount: f.stats.seenCount,
    lastSeenAt: f.stats.lastSeenAt,
    typicalHours: f.stats.typicalHours,
    ...(editor ? { typicalCost: f.stats.typicalCost } : {}),
  };
}

export type SortKey = 'used' | 'lowest_rate' | 'name' | 'updated' | 'seen';

export function compareRows(sort: SortKey) {
  const byName = (a: RowFacts, b: RowFacts) =>
    a.entry.name.localeCompare(b.entry.name, undefined, {
      sensitivity: 'base',
    });
  return (a: RowFacts, b: RowFacts) => {
    if (sort === 'name') return byName(a, b);
    if (sort === 'updated') {
      return b.entry.updatedAt.getTime() - a.entry.updatedAt.getTime();
    }
    if (sort === 'seen') {
      return b.stats.seenCount - a.stats.seenCount || byName(a, b);
    }
    if (sort === 'lowest_rate') {
      // "Not enough uses yet" goes last (AC-8)
      return (a.headline ?? 101) - (b.headline ?? 101) || byName(a, b);
    }
    return b.uses - a.uses || byName(a, b);
  };
}

export const activeOnly: Prisma.KnowledgeEntryWhereInput = {
  status: KnowledgeEntryStatus.ACTIVE,
};
