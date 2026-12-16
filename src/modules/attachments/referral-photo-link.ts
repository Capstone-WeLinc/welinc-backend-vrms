import { randomUUID } from 'crypto';
import { AttachmentKind, type Prisma } from '@prisma/client';
import {
  auditData,
  referralPhotosAddedEvent,
  systemActor,
} from '../vrms/audit-events';
import { PHOTO_KINDS } from './attachment-kinds';

/** The uploader of a file no person added (spec 0038's server made files, spec 0052's photos). */
export const SYSTEM_UPLOADER_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Spec 0052, AC-21 to AC-24: puts a referral's copied photos on its ticket as Before photos, in
 * the caller's transaction and under the ticket's row lock. Always Before, even after work
 * started or on a finished ticket: they were taken before the repair. No limit applies (AC-25).
 * A photo already linked is skipped, a removed one included, and so is one whose bytes are on the
 * ticket already (it stays on the referral only). Answers how many were linked.
 */
export async function linkReferralPhotos(
  tx: Prisma.TransactionClient,
  input: {
    referralId: string;
    ticketId: string;
    /** The work order the audit row names. */
    workOrder: string;
    at: Date;
    /** Only this photo: the one the worker just copied. */
    photoId?: string;
  },
): Promise<number> {
  const photos = await tx.referralPhoto.findMany({
    where: {
      referralId: input.referralId,
      state: 'COPIED',
      attachment: null,
      ...(input.photoId && { id: input.photoId }),
    },
    orderBy: { position: 'asc' },
  });
  if (photos.length === 0) return 0;
  const live = await tx.attachment.findMany({
    where: {
      repairTicketId: input.ticketId,
      kind: { in: PHOTO_KINDS },
      deletedAt: null,
      sha256: { in: photos.map((p) => p.sha256!) },
    },
    select: { sha256: true },
  });
  const onTicket = new Set(live.map((a) => a.sha256));
  const fresh = photos.filter((photo) => {
    if (onTicket.has(photo.sha256!)) return false;
    onTicket.add(photo.sha256!);
    return true;
  });
  if (fresh.length === 0) return 0;
  await tx.attachment.createMany({
    data: fresh.map((photo) => ({
      id: randomUUID(),
      repairTicketId: input.ticketId,
      kind: AttachmentKind.VEHICLE_PHOTO,
      referralPhotoId: photo.id,
      // The referral's own copy, never a second one
      storageKey: photo.storageKey!,
      thumbnailKey: photo.thumbnailKey,
      fileName: photo.fileName,
      mimeType: photo.mimeType!,
      sizeBytes: photo.sizeBytes!,
      width: photo.width,
      height: photo.height,
      sha256: photo.sha256!,
      uploadedByUserId: SYSTEM_UPLOADER_ID,
      uploadedByName: 'VMMS',
      createdAt: input.at,
    })),
  });
  await tx.auditLog.create({
    data: {
      repairTicketId: input.ticketId,
      ...auditData(
        systemActor('VMMS'),
        referralPhotosAddedEvent(fresh.length, input.workOrder),
        input.at,
      ),
    },
  });
  return fresh.length;
}
