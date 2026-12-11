import { BadRequestException } from '@nestjs/common';
import type { DueAtSource, HoldEndCause } from '@prisma/client';
import { CLOCK_SKEW_MS } from '../time-log/time-rules';

// Spec 0049: the pure rules of a hold, so they test without a database.

/** AC-1: the fixed codes of the built in hold reasons. The rules read these, never a name. */
export const HOLD_CODES = {
  parts: 'parts',
  approval: 'approval',
  tool: 'tool',
  other: 'other',
} as const;

export const HOLD_NOTE_MAX = 500;
/** AC-5: the expected date is at most 60 days after the hold's start. */
export const HOLD_MAX_AHEAD_DAYS = 60;
export const PART_NAME_MAX = 100;
export const PART_QTY_MIN = 1;
export const PART_QTY_MAX = 999;
export const SUPPLIER_MAX = 100;
/** AC-9 and AC-13: a rejection or a date change gives a reason of 5 to 500 characters. */
export const HOLD_REASON_MIN = 5;
export const HOLD_REASON_MAX = 500;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export type HoldPartInput = {
  name: string;
  quantity: number;
  supplier?: string | null;
};

/**
 * AC-5 (spec 0039 AC-6's clamp): the hold's start. The phone's queue time, never later than now
 * plus the skew (then now) and never before `notBefore` (the ticket's statusChangedAt, or the
 * hold's own start for a date change). No queue time: now.
 */
export function clampHoldTime(
  clockAt: Date | undefined,
  notBefore: Date,
  now: Date,
): Date {
  if (!clockAt) return now;
  const latest =
    clockAt.getTime() > now.getTime() + CLOCK_SKEW_MS ? now : clockAt;
  return latest < notBefore ? notBefore : latest;
}

/** The trimmed text, or null when blank. */
export function cleanText(text: string | null | undefined): string | null {
  const trimmed = text?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/** AC-5: the expected date is after the start and at most 60 days after it. */
export function expectedAtProblem(
  expectedAt: Date,
  startedAt: Date,
): string | null {
  if (expectedAt.getTime() <= startedAt.getTime()) {
    return 'Pick a time after the hold starts.';
  }
  if (expectedAt.getTime() - startedAt.getTime() > HOLD_MAX_AHEAD_DAYS * DAY) {
    return `Pick a date within ${HOLD_MAX_AHEAD_DAYS} days.`;
  }
  return null;
}

/**
 * AC-5 and AC-7: the field messages of a new hold, or null when it is fine. The note is required
 * for Other; parts are required (and only allowed) for Waiting for parts.
 */
export function holdProblems(input: {
  code: string | null;
  note: string | null;
  expectedAt: Date;
  startedAt: Date;
  parts: readonly HoldPartInput[];
}): Record<string, string> | null {
  const fields: Record<string, string> = {};
  if (input.code === HOLD_CODES.other && !input.note) {
    fields.note = 'Say why the ticket is on hold.';
  }
  if (input.note && input.note.length > HOLD_NOTE_MAX) {
    fields.note = `Keep the note to ${HOLD_NOTE_MAX} characters.`;
  }
  const date = expectedAtProblem(input.expectedAt, input.startedAt);
  if (date) fields.expectedAt = date;
  if (input.code === HOLD_CODES.parts) {
    if (input.parts.length === 0)
      fields.parts = 'List the parts you are waiting for.';
  } else if (input.parts.length > 0) {
    fields.parts = 'Only a parts hold lists parts.';
  }
  input.parts.forEach((part, i) => {
    const name = part.name.trim();
    if (name.length < 1 || name.length > PART_NAME_MAX) {
      fields[`parts.${i}.name`] =
        `Give the part a name of up to ${PART_NAME_MAX} characters.`;
    }
    if (
      !Number.isInteger(part.quantity) ||
      part.quantity < PART_QTY_MIN ||
      part.quantity > PART_QTY_MAX
    ) {
      fields[`parts.${i}.quantity`] =
        `Quantity is ${PART_QTY_MIN} to ${PART_QTY_MAX}.`;
    }
    if ((part.supplier?.trim().length ?? 0) > SUPPLIER_MAX) {
      fields[`parts.${i}.supplier`] =
        `Keep the supplier to ${SUPPLIER_MAX} characters.`;
    }
  });
  return Object.keys(fields).length > 0 ? fields : null;
}

/** AC-7: 400 VALIDATION_FAILED with the field messages. */
export function holdInvalid(
  fields: Record<string, string>,
): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    code: 'VALIDATION_FAILED',
    message: Object.values(fields),
    fields,
  });
}

/** AC-9 and AC-13: the trimmed reason of 5 to 500 characters, or a 400. */
export function decisionReason(
  raw: string | undefined,
  field = 'reason',
): string {
  const reason = raw?.trim() ?? '';
  if (reason.length < HOLD_REASON_MIN || reason.length > HOLD_REASON_MAX) {
    throw holdInvalid({
      [field]: `Give a reason of ${HOLD_REASON_MIN} to ${HOLD_REASON_MAX} characters.`,
    });
  }
  return reason;
}

/**
 * AC-11: the whole minutes from the start to the due date, never below 0 (a ticket already late
 * keeps no extra time). No due date: 0.
 */
export function workLeftMinutes(dueAt: Date | null, startedAt: Date): number {
  if (!dueAt) return 0;
  return Math.max(
    0,
    Math.floor((dueAt.getTime() - startedAt.getTime()) / MINUTE),
  );
}

const plusMinutes = (at: Date, minutes: number) =>
  new Date(at.getTime() + minutes * MINUTE);

/**
 * AC-11: the due date while held, `expectedAt + workLeftMinutes` with source HOLD; null for a
 * ticket that had no due date (it keeps none).
 */
export function heldDueAt(hold: {
  expectedAt: Date;
  workLeftMinutes: number;
  dueAtBefore: Date | null;
}): Date | null {
  return hold.dueAtBefore
    ? plusMinutes(hold.expectedAt, hold.workLeftMinutes)
    : null;
}

/** AC-11: on resume or an override to an open status, the end time plus the work left. */
export function restoredDueAt(
  hold: { workLeftMinutes: number; dueAtBefore: Date | null },
  endedAt: Date,
): Date | null {
  return hold.dueAtBefore ? plusMinutes(endedAt, hold.workLeftMinutes) : null;
}

/** The source a restored date goes back to; PRIORITY when none was saved. */
export function restoredSource(hold: {
  dueSourceBefore: DueAtSource | null;
}): DueAtSource {
  return hold.dueSourceBefore ?? 'PRIORITY';
}

/** AC-25: what BMS reads when a hold starts, "On hold, waiting for parts". */
export function holdStartBmsReason(reasonName: string): string {
  return `On hold, ${reasonName.trim().toLowerCase()}`;
}

/** AC-12: every other due date writer refuses a held ticket. */
export const TICKET_ON_HOLD = {
  statusCode: 409,
  code: 'TICKET_ON_HOLD',
  message: "Change the hold's expected date instead",
} as const;

export const RESUME_BMS_REASON = 'Work resumed';
export const REJECT_BMS_REASON = 'Hold rejected';

/** AC-14: a hold is late once its expected date has passed. Worked out on read. */
export function holdIsLate(hold: { expectedAt: Date }, now: Date): boolean {
  return hold.expectedAt.getTime() < now.getTime();
}

/**
 * AC-9, an ended hold rejected later: on a ticket still open whose date AC-11 restored at the end
 * (`dueAtRestored`) and that nobody changed since, the date moves back by the hold's length.
 * Answers the new date, or null to leave the date alone.
 */
export function dueAfterLateReject(
  hold: {
    startedAt: Date;
    endedAt: Date | null;
    endCause: HoldEndCause | null;
    dueAtRestored: Date | null;
  },
  ticket: { dueAt: Date | null; open: boolean },
): Date | null {
  if (!ticket.open || !hold.endedAt || !hold.dueAtRestored || !ticket.dueAt) {
    return null;
  }
  if (hold.endCause !== 'RESUMED' && hold.endCause !== 'OVERRIDE') return null;
  if (ticket.dueAt.getTime() !== hold.dueAtRestored.getTime()) return null;
  const length = hold.endedAt.getTime() - hold.startedAt.getTime();
  return new Date(ticket.dueAt.getTime() - Math.max(0, length));
}

/** AC-21 and AC-15: an undecided hold older than the confirm hours is flagged. */
export function holdConfirmOverdue(
  hold: { startedAt: Date },
  confirmHours: number,
  now: Date,
): boolean {
  return now.getTime() - hold.startedAt.getTime() > confirmHours * 60 * MINUTE;
}

/** AC-15: an open hold longer than the max days, from its start, is "On hold too long". */
export function holdTooLong(
  hold: { startedAt: Date },
  maxDays: number,
  now: Date,
): boolean {
  return now.getTime() - hold.startedAt.getTime() > maxDays * DAY;
}
