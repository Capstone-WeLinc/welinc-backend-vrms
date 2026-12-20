import { HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import type { AttachmentKind } from '@prisma/client';

// Spec 0017, API surface: the error bodies the web reads by `code`, with the message it shows.

export function attachmentError(
  status: HttpStatus,
  code: string,
  message: string,
): HttpException {
  return new HttpException({ statusCode: status, code, message }, status);
}

export const noFile = () =>
  attachmentError(
    HttpStatus.BAD_REQUEST,
    'NO_FILE',
    'Choose a file to upload.',
  );

export const forbiddenKind = () =>
  attachmentError(
    HttpStatus.FORBIDDEN,
    'FORBIDDEN_KIND',
    'You can’t add this kind of file to this ticket.',
  );

export const notYourFile = (action: 'remove' | 'move' = 'remove') =>
  attachmentError(
    HttpStatus.FORBIDDEN,
    'NOT_YOUR_FILE',
    action === 'move'
      ? 'You can only move photos you added yourself.'
      : 'You can only remove files you added yourself.',
  );

/** Spec 0018, AC-10. */
export const beforePhotoProtected = () =>
  attachmentError(
    HttpStatus.FORBIDDEN,
    'BEFORE_PHOTO_PROTECTED',
    'Before photos are protected once work starts. Ask a Chief Mechanic or Admin.',
  );

/** Spec 0018, AC-9: only a photo moves, and only to a photo group. */
export const notAPhotoMove = () =>
  attachmentError(
    HttpStatus.BAD_REQUEST,
    'NOT_A_PHOTO',
    'Only photos can move between Before and After.',
  );

/** Spec 0018, AC-9 and AC-21: the same file is already live in the target group. */
export const photoAlreadyThere = (kind: AttachmentKind) =>
  attachmentError(
    HttpStatus.CONFLICT,
    'DUPLICATE_PHOTO',
    `This photo is already in ${kind === 'PROOF' ? 'After' : 'Before'}.`,
  );

/** Spec 0024, AC-21: only a photo upload may name its group. */
export const groupNotForDocuments = () =>
  attachmentError(
    HttpStatus.BAD_REQUEST,
    'GROUP_NOT_FOR_DOCUMENTS',
    'Only photos go into Before or After.',
  );

export const attachmentNotFound = () =>
  new NotFoundException('Attachment not found');

export const issueNotOnTicket = () =>
  attachmentError(
    HttpStatus.BAD_REQUEST,
    'ISSUE_NOT_ON_TICKET',
    'That issue is not on this ticket. Reload the page and try again.',
  );

export const ticketFinished = (statusLabel: string) =>
  attachmentError(
    HttpStatus.CONFLICT,
    'TICKET_FINISHED',
    `This ticket is ${statusLabel}. Files can no longer change.`,
  );

/** An unlocked finished ticket takes documents and new After photos; the rest of its files stay. */
export const fileStays = (
  statusLabel: string,
  kind: AttachmentKind,
  change: 'add' | 'remove' | 'move' = 'add',
) =>
  attachmentError(
    HttpStatus.CONFLICT,
    'TICKET_FINISHED',
    kind === 'PROOF'
      ? change === 'remove'
        ? `This ticket is ${statusLabel}. Only After photos added since it was unlocked can be removed.`
        : `This ticket is ${statusLabel}. After photos can be added, but not moved or removed.`
      : kind === 'VEHICLE_PHOTO'
        ? `This ticket is ${statusLabel}. Before photos can no longer change.`
        : `This ticket is ${statusLabel}. Its job order can no longer change.`,
  );

/** Spec 0018, AC-3: the message names the group that is full. */
export const photoLimitReached = (kind: AttachmentKind, max: number) =>
  attachmentError(
    HttpStatus.CONFLICT,
    'PHOTO_LIMIT_REACHED',
    `This ticket already has ${max} ${kind === 'PROOF' ? 'after' : 'before'} photos, the most allowed. Remove one to add another.`,
  );

export const documentLimitReached = (max: number) =>
  attachmentError(
    HttpStatus.CONFLICT,
    'DOCUMENT_LIMIT_REACHED',
    `This ticket already has ${max} documents, the most allowed. Remove one to add another.`,
  );

export const fileTooLarge = (maxMb: number, actual: string) =>
  attachmentError(
    HttpStatus.PAYLOAD_TOO_LARGE,
    'FILE_TOO_LARGE',
    `Files can be up to ${maxMb} MB. This one is ${actual}.`,
  );

export const fileTypeNotAllowed = (
  kindLabel: string,
  acceptsLabel: string,
  detected: string,
) =>
  attachmentError(
    HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    'FILE_TYPE_NOT_ALLOWED',
    `${kindLabel} accepts ${acceptsLabel}. This file is ${detected}.`,
  );

export const fileUnreadable = () =>
  attachmentError(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'FILE_UNREADABLE',
    'This image could not be read. Try taking the photo again.',
  );

export const pdfUnreadable = () =>
  attachmentError(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'FILE_UNREADABLE',
    'This PDF could not be read. Save or print it as a new PDF and try again.',
  );

export const fileEncrypted = () =>
  attachmentError(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'FILE_ENCRYPTED',
    'Password protected or locked PDFs can’t be attached. Save or print it as a new PDF first.',
  );

export const pdfTooManyPages = (max: number, pageCount: number) =>
  attachmentError(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'PDF_TOO_MANY_PAGES',
    `PDFs can have 1 to ${max} pages. This one has ${pageCount}.`,
  );

// Spec 0038, 0003 AC-33: receipts linked to an outside shop job
export const jobReceiptOnly = () =>
  attachmentError(
    HttpStatus.BAD_REQUEST,
    'JOB_RECEIPT_ONLY',
    'Only a receipt can be added to a shop job.',
  );

export const jobNotTakingReceipts = () =>
  attachmentError(
    HttpStatus.CONFLICT,
    'JOB_NOT_OPEN',
    'This shop job no longer takes receipts. Reload and try again.',
  );

export const jobReceiptKept = () =>
  attachmentError(
    HttpStatus.CONFLICT,
    'JOB_CLOSED',
    'This shop job is closed, so its receipts stay.',
  );

/** Spec 0052, AC-27: a photo from the VMMS inspection stays in Before. */
export const vmmsPhotoStays = () =>
  attachmentError(
    HttpStatus.CONFLICT,
    'FILE_FROM_VMMS',
    "Photos from the VMMMS inspection can't be moved.",
  );

/** Spec 0052, AC-28: removing one needs ticket.files.remove_vmms. */
export const vmmsPhotoProtected = () =>
  attachmentError(
    HttpStatus.FORBIDDEN,
    'FILE_FROM_VMMS',
    'Only an Admin can remove a photo from the VMMMS inspection.',
  );

/** Spec 0052, AC-29: the reason goes into the ticket's Activity. */
export const vmmsPhotoReason = () =>
  attachmentError(
    HttpStatus.BAD_REQUEST,
    'REASON_REQUIRED',
    'Say why this photo is being removed (5 to 500 characters).',
  );
