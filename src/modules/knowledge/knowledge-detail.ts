import {
  FeedbackKind,
  FixFeedbackReason,
  Prisma,
  SuggestionStatus,
} from '@prisma/client';
import type { SettingsService } from '../../settings/settings.service';
import {
  headline,
  headlineCounts,
  loadUses,
  Period,
  periodStart,
} from './knowledge-headline';
import { countTrucks, loadFleet } from './knowledge-applies';
import { loadNeedsReview, reviewRules } from './knowledge-needs-review';

// Spec 0044 AC-16, AC-20, AC-31: what GET /entries/:id adds to the guide itself.

type Db = Prisma.TransactionClient;

/** Fleet trucks the guide applies to: listed models plus pinned trucks, no double count. */
async function loadTruckCount(db: Db, entryId: string) {
  const entry = await db.knowledgeEntry.findUnique({
    where: { id: entryId },
    select: {
      truckModels: { select: { makeKey: true, modelKey: true, label: true } },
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
    },
  });
  if (!entry) return null;
  const fleet = await loadFleet(db);
  return {
    trucks: countTrucks(
      {
        models: entry.truckModels,
        pins: entry.trucks.map(({ vehicle: v }) => ({
          vehicleId: v.id,
          plate: v.plateNumber,
          make: v.make,
          model: v.model,
          retired: !v.isActive || v.deletedAt !== null,
        })),
      },
      fleet,
    ),
    fleet: fleet.length,
  };
}

export async function loadDetailSignals(
  db: Db,
  settings: SettingsService,
  entryId: string,
  editor: boolean,
  period: Period,
) {
  const minUses = settings.get('knowledge.rate_min_uses');
  const [usesMap, unsafe, review, waiting, appliesTo] = await Promise.all([
    loadUses(db, [entryId], periodStart(period)),
    db.knowledgeFeedback.findFirst({
      where: {
        entryId,
        kind: FeedbackKind.FLAG,
        reason: FixFeedbackReason.UNSAFE,
        handledAt: null,
      },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true, note: true },
    }),
    editor
      ? loadNeedsReview(db, [entryId], reviewRules(settings))
      : Promise.resolve(null),
    editor
      ? Promise.all([
          db.knowledgeSuggestion.count({
            where: { entryId, status: SuggestionStatus.OPEN },
          }),
          db.knowledgeFeedback.count({
            where: {
              entryId,
              handledAt: null,
              NOT: {
                kind: FeedbackKind.FLAG,
                reason: FixFeedbackReason.UNSAFE,
              },
            },
          }),
          db.knowledgeFeedback.count({
            where: {
              entryId,
              handledAt: null,
              kind: FeedbackKind.FLAG,
              reason: FixFeedbackReason.UNSAFE,
            },
          }),
        ])
      : Promise.resolve(null),
    loadTruckCount(db, entryId),
  ]);
  const uses = usesMap.get(entryId) ?? [];
  const percent = headline(uses, minUses);
  return {
    headline: {
      percent,
      ...headlineCounts(uses),
      uses: headlineCounts(uses).ratedUses,
      fixedFirstTime: headlineCounts(uses).fixedFirstTimeCount,
      repeatWindowDays: settings.get('knowledge.repeat_window_days'),
      minUses,
      period,
      label:
        percent === null
          ? 'Not enough uses yet'
          : `${percent}% fixed first time`,
    },
    appliesToCount: appliesTo,
    // The red strip, for everyone: the fix stays visible and linkable
    openUnsafe: unsafe
      ? { flaggedAt: unsafe.createdAt, note: unsafe.note }
      : null,
    ...(review
      ? {
          needsReview: review.get(entryId) ?? [],
          // What Mark reviewed leaves alone, and what it clears (AC-28)
          alsoWaiting: waiting
            ? {
                suggestedChanges: waiting[0],
                feedbackRows: waiting[1],
                unsafeFlags: waiting[2],
              }
            : null,
        }
      : {}),
  };
}
