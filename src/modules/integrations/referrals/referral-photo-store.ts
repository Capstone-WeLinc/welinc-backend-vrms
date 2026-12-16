import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../shared/prisma.service';
import type { StoredReferralPhoto } from '../../attachments/attachments.service';
import { linkReferralPhotos } from '../../attachments/referral-photo-link';
import { publish, queueMessage } from '../../notifications/notify-channel';
import { LEASE_EXPIRED } from '../deliveries/retry-rule';
import { referralLabel } from './referral-intake';
import type { PhotoUpdate } from './referral-photo-rule';

/** A claimed photo is leased this long: 30 s to fetch it, then the rebuild and the writes. */
export const PHOTO_LEASE_MS = 2 * 60_000;

/** A photo the worker claimed. `attempts` already counts the try about to happen. */
export type ClaimedPhoto = {
  id: string;
  referralId: string;
  vmmsPhotoId: string;
  fileName: string;
  attempts: number;
  firstAttemptAt: Date;
};

/** Spec 0052, AC-11, AC-21 and AC-22: the photo rows' SQL, kept apart from the worker. */
@Injectable()
export class ReferralPhotoStore {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Claims the most overdue photo, of one referral when given. Its attempt is counted now and the
   * next one is set to the end of the lease, so another replica skips it and a copy that dies
   * comes back by itself.
   */
  async claim(now: Date, referralId?: string): Promise<ClaimedPhoto | null> {
    const lease = new Date(now.getTime() + PHOTO_LEASE_MS);
    const rows = await this.prisma.$queryRaw<ClaimedPhoto[]>`
      UPDATE referral_photos SET
        attempts = attempts + 1,
        first_attempt_at = COALESCE(first_attempt_at, ${now}),
        next_attempt_at = ${lease},
        lease_until = ${lease},
        last_status_code = NULL,
        last_error = ${LEASE_EXPIRED}
      WHERE id = (
        SELECT id FROM referral_photos
        WHERE state = 'PENDING'
          AND next_attempt_at <= ${now}
          AND (${referralId ?? null}::uuid IS NULL OR referral_id = ${referralId ?? null}::uuid)
        ORDER BY next_attempt_at, position
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING
        id,
        referral_id AS "referralId",
        vmms_photo_id AS "vmmsPhotoId",
        file_name AS "fileName",
        attempts,
        first_attempt_at AS "firstAttemptAt"
    `;
    return rows[0] ?? null;
  }

  /** The outcome of a try with no copy. A row a later try or a Retry took over is left alone. */
  async settle(row: ClaimedPhoto, update: PhotoUpdate): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.referralPhoto.updateMany({
        where: {
          id: row.id,
          state: 'PENDING',
          attempts: row.attempts,
          firstAttemptAt: row.firstAttemptAt,
        },
        data: { ...update, leaseUntil: null },
      });
      // An open referral stops saying "Copying" (spec 0037's queue signal)
      if (update.state !== 'PENDING') {
        await publish(tx, [queueMessage('referrals')]);
      }
    });
  }

  /**
   * The copy is stored: marks the photo COPIED and, when its referral already has a ticket, puts
   * it there (AC-22). The referral's row lock comes first, as in create and Add to ticket, so a
   * photo copied while someone decides the referral is linked by exactly one of the two.
   */
  async copied(
    row: ClaimedPhoto,
    stored: StoredReferralPhoto,
    now: Date,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM referrals WHERE id = ${row.referralId}::uuid FOR UPDATE
      `;
      const { count } = await tx.referralPhoto.updateMany({
        where: { id: row.id, state: { not: 'COPIED' } },
        data: {
          ...stored,
          state: 'COPIED',
          reason: null,
          leaseUntil: null,
          lastStatusCode: 200,
          lastError: null,
          copiedAt: now,
        },
      });
      if (count === 0) return;
      await publish(tx, [queueMessage('referrals')]);
      const referral = await tx.referral.findUniqueOrThrow({
        where: { id: row.referralId },
        select: { repairTicketId: true, workOrderNumber: true },
      });
      if (!referral.repairTicketId) return;
      await tx.$queryRaw`
        SELECT id FROM repair_tickets
        WHERE id = ${referral.repairTicketId}::uuid FOR NO KEY UPDATE
      `;
      await linkReferralPhotos(tx, {
        referralId: row.referralId,
        ticketId: referral.repairTicketId,
        workOrder: referralLabel(referral),
        at: now,
        photoId: row.id,
      });
    });
  }
}
