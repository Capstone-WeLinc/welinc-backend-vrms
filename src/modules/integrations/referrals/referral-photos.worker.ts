import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { reportJobFailure } from '../../../monitoring/job-failure';
import {
  AttachmentsService,
  UnusablePhotoError,
} from '../../attachments/attachments.service';
import { Semaphore } from '../../attachments/semaphore';
import { errorFromThrown } from '../deliveries/retry-rule';
import { type FailedCopy, photoNextState } from './referral-photo-rule';
import { type ClaimedPhoto, ReferralPhotoStore } from './referral-photo-store';
import { VmmsPhotoClient } from './vmms-photo.client';

export const PHOTO_INTERVAL_MS = 60_000;
/** Photos copied side by side in one replica, whoever asked for them. */
export const COPY_CONCURRENCY = 3;

/**
 * Spec 0052, AC-9 to AC-13: copies each photo a referral listed into VRMS's own storage, at once
 * when the referral arrives (`kick`) and every minute for whatever is due. A photo that can't be
 * copied never blocks the referral or its ticket.
 */
@Injectable()
export class ReferralPhotoWorker {
  private readonly logger = new Logger(ReferralPhotoWorker.name);
  private readonly slots = new Semaphore(COPY_CONCURRENCY);
  private running = false;

  constructor(
    private readonly store: ReferralPhotoStore,
    private readonly vmms: VmmsPhotoClient,
    private readonly attachments: AttachmentsService,
  ) {}

  @Interval(PHOTO_INTERVAL_MS)
  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.safely();
    } finally {
      this.running = false;
    }
  }

  /** Tries one referral's due photos now, without making the caller wait. */
  kick(referralId: string): void {
    void this.safely(referralId);
  }

  private async safely(referralId?: string): Promise<void> {
    try {
      await this.copyDue(referralId);
    } catch (error) {
      this.logger.error(
        `Referral photo copy failed: ${errorFromThrown(error)}`,
      );
      reportJobFailure('referral-photos', error);
    }
  }

  /**
   * Copies every photo due now. Each is claimed only once a slot is free, so its lease never runs
   * out while it waits. Exposed for tests.
   */
  async copyDue(
    referralId?: string,
    now: () => Date = () => new Date(),
  ): Promise<void> {
    const dueBy = now();
    const lane = async () => {
      while (
        await this.slots.run(async () => {
          const row = await this.store.claim(dueBy, referralId);
          if (row) await this.copy(row, now);
          return row !== null;
        })
      );
    };
    await Promise.all(Array.from({ length: COPY_CONCURRENCY }, lane));
  }

  private async copy(row: ClaimedPhoto, now: () => Date): Promise<void> {
    const failed = await this.tryCopy(row, now);
    if (!failed) return;
    const update = photoNextState(failed, row, now());
    await this.store.settle(row, update);
    if (update.state !== 'PENDING') {
      this.logger.warn(
        `Referral photo ${row.id} ${update.state.toLowerCase()}: ${update.lastStatusCode ?? 'no answer'} ${update.lastError ?? ''}`,
      );
    }
  }

  /** Null when the photo is copied, else why it is not. */
  private async tryCopy(
    row: ClaimedPhoto,
    now: () => Date,
  ): Promise<FailedCopy | null> {
    const answer = await this.vmms.photo(
      row.referralId,
      row.vmmsPhotoId,
      this.attachments.limits().maxFileMb * 1024 * 1024,
    );
    if (answer.kind === 'too_large') {
      return { kind: 'unusable', error: 'FILE_TOO_LARGE' };
    }
    if (answer.kind !== 'photo') return answer;
    try {
      const stored = await this.attachments.storeReferralPhoto({
        referralId: row.referralId,
        photoId: row.id,
        fileName: row.fileName,
        bytes: answer.bytes,
      });
      await this.store.copied(row, stored, now());
      return null;
    } catch (error) {
      if (error instanceof UnusablePhotoError) {
        return { kind: 'unusable', error: error.message };
      }
      // Our own storage or database: worth another try, like a network error
      return { kind: 'no_answer', error: errorFromThrown(error) };
    }
  }
}
