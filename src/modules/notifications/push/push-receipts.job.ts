import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import type { Env } from '../../../config/env';
import { reportJobFailure } from '../../../monitoring/job-failure';
import { PrismaService } from '../../../shared/prisma.service';
import {
  chunk,
  DEVICE_NOT_REGISTERED,
  fetchExpoReceipts,
  RECEIPT_CHUNK,
  type ExpoReceipt,
} from './expo-push';
import { PUSH_FETCH } from './push.sender';

const MINUTE_MS = 60_000;
/** AC-22: receipts are checked for pushes sent between 15 minutes and 24 hours ago. */
export const RECEIPT_MIN_AGE_MS = 15 * MINUTE_MS;
export const RECEIPT_MAX_AGE_MS = 24 * 60 * MINUTE_MS;
/** One run checks at most this many sends; the next run takes the rest. */
export const RECEIPT_BATCH = 5000;

/** What one receipt does to its send row, and whether its phone must be disabled. */
export function receiptEffect(receipt: ExpoReceipt): {
  status: 'DELIVERED' | 'FAILED';
  error: string | null;
  disableDevice: boolean;
} {
  if (receipt.status === 'ok')
    return { status: 'DELIVERED', error: null, disableDevice: false };
  return {
    status: 'FAILED',
    error: receipt.error,
    disableDevice: receipt.error === DEVICE_NOT_REGISTERED,
  };
}

/**
 * VRMS spec 0035, AC-22: every 15 minutes, reads Expo's receipts for pushes sent between 15
 * minutes and 24 hours ago. A receipt marks its send delivered or failed; DeviceNotRegistered
 * also disables the phone. A send with no receipt yet waits for the next run. Two replicas
 * running at once only write the same answers twice.
 */
@Injectable()
export class PushReceiptsJob {
  private readonly logger = new Logger(PushReceiptsJob.name);
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    @Optional() @Inject(PUSH_FETCH) fetchFn?: typeof fetch,
  ) {
    this.fetchFn = fetchFn ?? fetch;
  }

  @Cron('0 */15 * * * *')
  async run(now = new Date()): Promise<number> {
    const token = this.config.get('EXPO_ACCESS_TOKEN', { infer: true });
    if (!token) return 0;
    try {
      const sends = await this.prisma.pushSend.findMany({
        where: {
          status: 'SENT',
          expoTicketId: { not: null },
          createdAt: {
            gte: new Date(now.getTime() - RECEIPT_MAX_AGE_MS),
            lte: new Date(now.getTime() - RECEIPT_MIN_AGE_MS),
          },
        },
        select: { id: true, expoTicketId: true, pushDeviceId: true },
        orderBy: { createdAt: 'asc' },
        take: RECEIPT_BATCH,
      });
      let checked = 0;
      for (const part of chunk(sends, RECEIPT_CHUNK)) {
        const receipts = await fetchExpoReceipts(
          this.fetchFn,
          token,
          part.map((s) => s.expoTicketId as string),
        );
        for (const send of part) {
          const receipt = receipts.get(send.expoTicketId as string);
          if (!receipt) continue;
          const effect = receiptEffect(receipt);
          const mark = this.prisma.pushSend.update({
            where: { id: send.id },
            data: {
              status: effect.status,
              error: effect.error,
              checkedAt: now,
            },
          });
          if (effect.disableDevice) {
            await this.prisma.$transaction([
              mark,
              this.prisma.pushDevice.updateMany({
                where: { id: send.pushDeviceId, disabledAt: null },
                data: {
                  disabledAt: now,
                  disabledReason: DEVICE_NOT_REGISTERED,
                },
              }),
            ]);
          } else {
            await mark;
          }
          checked += 1;
        }
      }
      if (checked > 0) this.logger.log(`Checked ${checked} push receipts`);
      return checked;
    } catch (error) {
      this.logger.error('Push receipts check failed', error as Error);
      reportJobFailure('push-receipts', error);
      return 0;
    }
  }
}
