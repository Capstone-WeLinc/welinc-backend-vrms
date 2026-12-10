import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { RepairStatus } from '@prisma/client';

// Spec 0034: the pure rules of a transfer request, so they test without a database.

/** AC-1: the statuses a request may be made in and may stay waiting in (spec 0049, AC-4a: On hold too). */
export const TRANSFERABLE_STATUSES: readonly RepairStatus[] = [
  RepairStatus.ASSIGNED,
  RepairStatus.IN_PROGRESS,
  RepairStatus.ON_HOLD,
];

export function isTransferable(status: RepairStatus): boolean {
  return TRANSFERABLE_STATUSES.includes(status);
}

export { TRANSFER_REASON_LIST } from '../lookups/lookup-lists';

/** AC-2: the key of the reason that makes the note required. */
export const OTHER_REASON_KEY = 'other';
export const TRANSFER_NOTE_MAX = 500;

/** AC-6: the rejection reason after trimming. */
export const REJECT_REASON_MIN = 5;
export const REJECT_REASON_MAX = 500;

/** The trimmed note, or null when blank. */
export function cleanNote(note: string | null | undefined): string | null {
  const trimmed = note?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/** AC-2: the note is required with Other and never longer than 500 characters. */
export function noteProblem(
  reasonKey: string,
  note: string | null,
): string | null {
  if (reasonKey === OTHER_REASON_KEY && !note) {
    return 'Say why in the note when the reason is Other.';
  }
  if (note && note.length > TRANSFER_NOTE_MAX) {
    return `Keep the note to ${TRANSFER_NOTE_MAX} characters.`;
  }
  return null;
}

/** The mechanic a replacement or a suggestion must be. */
export type CandidateMechanic = {
  id: string;
  authUserId: string;
  isActive: boolean;
  assignable: boolean;
};

/**
 * AC-2 and AC-5: a suggested or replacement mechanic is active and assignable, isn't the
 * requester, isn't already on the ticket, and (for a replacement) didn't verify the ticket.
 */
export function candidateProblem(
  candidate: CandidateMechanic | null,
  requesterMechanicId: string,
  onTicket: readonly string[],
  verifiedByUserId: string | null,
): string | null {
  if (!candidate || !candidate.isActive || !candidate.assignable) {
    return 'Pick a mechanic who can take tickets.';
  }
  if (candidate.id === requesterMechanicId) {
    return 'Pick someone other than the person asking.';
  }
  if (onTicket.includes(candidate.id)) {
    return 'That mechanic is already on this ticket.';
  }
  if (verifiedByUserId && candidate.authUserId === verifiedByUserId) {
    return "The person who verified this ticket can't be added to it.";
  }
  return null;
}

/** AC-5: a replacement is required unless at least one other mechanic stays on the ticket. */
export function needsReplacement(
  requesterMechanicId: string,
  onTicket: readonly string[],
): boolean {
  return !onTicket.some((id) => id !== requesterMechanicId);
}

// ── Errors ──────────────────────────────────────────────────────────────────

export const transferNotFound = () =>
  new NotFoundException({
    statusCode: 404,
    code: 'TRANSFER_NOT_FOUND',
    message: 'This transfer request was not found.',
  });

/** AC-3 */
export const transferPending = () =>
  new ConflictException({
    statusCode: 409,
    code: 'TRANSFER_PENDING',
    message: 'A transfer request is already waiting on this ticket.',
  });

/** AC-1 */
export const transferNotAllowed = () =>
  new ConflictException({
    statusCode: 409,
    code: 'TRANSFER_NOT_ALLOWED',
    message:
      'A transfer can only be asked for while the ticket is Assigned or In progress.',
  });

/** AC-9 */
export const transferDecided = () =>
  new ConflictException({
    statusCode: 409,
    code: 'TRANSFER_DECIDED',
    message: 'This transfer request was already answered or withdrawn.',
  });

/** AC-10 */
export const ownTransfer = () =>
  new ForbiddenException({
    statusCode: 403,
    code: 'OWN_TRANSFER',
    message: 'Someone else must decide your own transfer request.',
  });

export const badTransfer = (message: string) =>
  new BadRequestException({ statusCode: 400, message });
