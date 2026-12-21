import { Injectable } from '@nestjs/common';
import type { AppAbility } from '../../auth/permissions/ability.factory';

// Spec 0044 AC-28, AC-30: the To review list takes its rows from registered sources. This file
// holds the contract; spec 0042 registers its two (AI flags, AI drafts) through the registry, so
// /review and /review/count serve them with no AI route of their own.

export type ReviewRow = {
  /** The source's type: NEEDS_REVIEW, FROM_MECHANICS, TICKET_CHANGES, RECURRING, AI_FLAGS, AI_DRAFTS. */
  type: string;
  /** Stable within its type, for the row's key and the panel. */
  key: string;
  entryId: string | null;
  title: string;
  reason: string;
  count: number;
  /** When the thing began, for the age ("3 d"). */
  since: Date;
  /** Unsafe items sort first. */
  unsafe: boolean;
  /** What the side panel shows and acts on. */
  payload: unknown;
};

export interface ReviewSource {
  type: string;
  /** Labels the type filter. */
  label: string;
  /** Recurring problems stay out of the sidebar count (AC-30). */
  inCount: boolean;
  /** With an ability, ticket details the caller may not read are left out; a count passes none. */
  rows(ability?: AppAbility): Promise<ReviewRow[]>;
  /** A cheaper count than rows().length, when the source has one. */
  count?(): Promise<number>;
}

@Injectable()
export class KnowledgeReviewRegistry {
  private readonly sources = new Map<string, ReviewSource>();

  /** A later registration of the same type replaces the earlier one. */
  register(source: ReviewSource) {
    this.sources.set(source.type, source);
  }

  all(): ReviewSource[] {
    return [...this.sources.values()];
  }
}

/** Unsafe first, then the oldest first (the longest waiting). */
export function sortRows(rows: ReviewRow[]): ReviewRow[] {
  return [...rows].sort(
    (a, b) =>
      Number(b.unsafe) - Number(a.unsafe) ||
      a.since.getTime() - b.since.getTime() ||
      a.key.localeCompare(b.key),
  );
}

export const REVIEW_PAGE_SIZE = 20;

export function page<T>(
  rows: T[],
  pageNumber: number,
  size = REVIEW_PAGE_SIZE,
) {
  const start = (Math.max(pageNumber, 1) - 1) * size;
  return rows.slice(start, start + size);
}
