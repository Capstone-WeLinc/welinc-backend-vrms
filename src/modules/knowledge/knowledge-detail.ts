import {
  FeedbackKind,
  FixFeedbackReason,
  Prisma,
  SuggestionStatus,
} from '@prisma/client';
import type { SettingsService } from '../../settings/settings.service';
import {
  counted,
  fixedFirstTime,
  headline,
  loadUses,
  Period,
  periodStart,
} from './knowledge-headline';
import { loadNeedsReview, reviewRules } from './knowledge-needs-review';

// Spec 0044 AC-16, AC-20, AC-31: what GET /entries/:id adds to the guide itself.

type Db = Prisma.TransactionClient;

export async function loadDetailSignals(
  db: Db,
  settings: SettingsService,
  entryId: string,
  editor: boolean,
  period: Period,
) {
  const minUses = settings.get('knowledge.rate_min_uses');
  const [usesMap, unsafe, review, waiting] = await Promise.all([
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
  ]);
  const uses = usesMap.get(entryId) ?? [];
  const tried = uses.filter(counted);
  const percent = headline(uses, minUses);
  return {
    headline: {
      percent,
      uses: tried.length,
      fixedFirstTime: tried.filter(fixedFirstTime).length,
      minUses,
      period,
      label:
        percent === null
          ? 'Not enough uses yet'
          : `${percent}% fixed first time`,
    },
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
