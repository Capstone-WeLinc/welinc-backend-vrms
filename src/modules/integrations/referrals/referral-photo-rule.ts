import type { ReferralPhotoState } from '@prisma/client';
import {
  LEASE_EXPIRED,
  nextState,
  type SendOutcome,
} from '../deliveries/retry-rule';

// Spec 0052, AC-11: what one copy attempt means for its photo. Pure, on top of the integration's
// one retry rule, so photos and deliveries wait the same way.

/** A photo is tried for this long after its first attempt. */
export const PHOTO_WINDOW_HOURS = 24;

export const REMOVED_IN_VMMS = 'Removed in VMMMS';
export const NOT_USABLE = 'Not a usable photo';
export const REFUSED_BY_VMMS = 'VMMMS refused it';
export const NOT_COPIED_IN_TIME = 'Not copied within 24 hours';

/** An attempt that did not end in a copy. `unusable`: the bytes came but VRMS can't keep them. */
export type FailedCopy = SendOutcome | { kind: 'unusable'; error: string };

export type PhotoUpdate = {
  state: Extract<ReferralPhotoState, 'PENDING' | 'SKIPPED' | 'FAILED'>;
  reason: string | null;
  lastStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt?: Date;
};

const GONE = new Set([404, 410]);

/** `attempts` already counts this try, and `firstAttemptAt` is set (the claim does both). */
export function photoNextState(
  outcome: FailedCopy,
  row: { attempts: number; firstAttemptAt: Date },
  now: Date,
): PhotoUpdate {
  if (outcome.kind === 'unusable') {
    return {
      state: 'SKIPPED',
      reason: NOT_USABLE,
      lastStatusCode: 200,
      lastError: outcome.error,
    };
  }
  if (outcome.kind === 'answer' && GONE.has(outcome.status)) {
    return {
      state: 'SKIPPED',
      reason: REMOVED_IN_VMMS,
      lastStatusCode: outcome.status,
      lastError: outcome.error,
    };
  }
  const next = nextState(outcome, row, now, PHOTO_WINDOW_HOURS);
  if (next.status === 'PENDING') {
    return {
      state: 'PENDING',
      reason: null,
      lastStatusCode: next.lastStatusCode,
      lastError: next.lastError,
      nextAttemptAt: next.nextAttemptAt,
    };
  }
  // A retryable answer ends here only when its 24 hours are over
  const refused =
    nextState(outcome, { ...row, firstAttemptAt: now }, now, PHOTO_WINDOW_HOURS)
      .status === 'FAILED';
  return {
    state: 'FAILED',
    reason: refused ? REFUSED_BY_VMMS : NOT_COPIED_IN_TIME,
    lastStatusCode: next.lastStatusCode,
    lastError: next.status === 'FAILED' ? next.lastError : LEASE_EXPIRED,
  };
}
