import type { AiIssueSuggestion, KnowledgeEntryStatus } from '@prisma/client';
import { embeddingText, textHash } from '../embedding.service';

// Spec 0042, AC-6 and AC-10a: the pure rules about a stored suggestion

export function inputHash(description: string): string {
  return textHash(embeddingText(description));
}

type Stored = Pick<
  AiIssueSuggestion,
  | 'kind'
  | 'matchBy'
  | 'knowledgeEntryId'
  | 'baseEntryVersion'
  | 'inputHash'
  | 'embedModel'
>;

export type IssueNow = {
  description: string;
  knowledgeEntryId: string | null;
};

export type BaseNow = {
  status: KnowledgeEntryStatus;
  version: number | null;
} | null;

/**
 * Whether a suggestion no longer describes the issue. `base` is the suggestion's own fix as it is
 * today. A fix the issue links itself stays the base even when deactivated, or every new
 * suggestion for it would be out of date at once.
 */
export function outOfDate(
  suggestion: Stored,
  issue: IssueNow,
  base: BaseNow,
  embedModel: string,
): boolean {
  if (suggestion.inputHash !== inputHash(issue.description)) return true;
  if (suggestion.embedModel !== embedModel) return true;
  const linked = issue.knowledgeEntryId;
  if (linked && linked !== suggestion.knowledgeEntryId) return true;
  if (suggestion.matchBy === 'LINKED' && !linked) return true;
  if (suggestion.kind !== 'KNOWN_FIX') return false;
  if (!base) return true;
  if (suggestion.matchBy === 'MEANING' && base.status !== 'ACTIVE') return true;
  return (base.version ?? 0) > (suggestion.baseEntryVersion ?? 0);
}

export type SuggestionState = 'READY' | 'PENDING' | 'STALE' | 'NONE';

export function stateOf(
  suggestion: { outOfDate: boolean } | null,
  jobActive: boolean,
): SuggestionState {
  if (suggestion && !suggestion.outOfDate) return 'READY';
  if (!jobActive) return 'NONE';
  return suggestion ? 'STALE' : 'PENDING';
}
