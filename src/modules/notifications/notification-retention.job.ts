import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { reportJobFailure } from '../../monitoring/job-failure';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/** AC-28: rows kept only for email (Bell off) go after this many days, read or not. */
export const EMAIL_ONLY_RETENTION_DAYS = 7;
/** Spec 0035: push send records go after a week, phones disabled for a month go too. */
export const PUSH_SEND_RETENTION_DAYS = 7;
export const DISABLED_DEVICE_RETENTION_DAYS = 30;

/**
 * Spec 0031, AC-28: every night, deletes read bell items older than
 * `notifications.read_retention_days`, unread ones older than `notifications.unread_retention_days`,
 * and rows kept only for email after 7 days. Ages count from `createdAt` (its index serves this).
 * One delete, so running it on two replicas at once only deletes the same rows. An email still
 * queued for a deleted row finds nothing to send and is dismissed (AC-22); the email delay is at
 * most an hour, so that never happens with these ages. The due alert markers live on the ticket,
 * so retention never makes an alert repeat (AC-4).
 */
@Injectable()
export class NotificationRetentionJob {
  private readonly logger = new Logger(NotificationRetentionJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  @Cron('0 45 3 * * *', { timeZone: 'Asia/Manila' })
  async run(now = new Date()): Promise<number> {
    try {
      const before = (days: number) => new Date(now.getTime() - days * DAY_MS);
      const readDays = this.settings.get('notifications.read_retention_days');
      const unreadDays = this.settings.get(
        'notifications.unread_retention_days',
      );
      const { count } = await this.prisma.notification.deleteMany({
        where: {
          OR: [
            {
              inApp: true,
              readAt: { not: null },
              createdAt: { lt: before(readDays) },
            },
            {
              inApp: true,
              readAt: null,
              createdAt: { lt: before(unreadDays) },
            },
            {
              inApp: false,
              createdAt: { lt: before(EMAIL_ONLY_RETENTION_DAYS) },
            },
          ],
        },
      });
      if (count > 0) this.logger.log(`Deleted ${count} old notifications`);
      const sends = await this.prisma.pushSend.deleteMany({
        where: { createdAt: { lt: before(PUSH_SEND_RETENTION_DAYS) } },
      });
      const devices = await this.prisma.pushDevice.deleteMany({
        where: { disabledAt: { lt: before(DISABLED_DEVICE_RETENTION_DAYS) } },
      });
      if (sends.count + devices.count > 0) {
        this.logger.log(
          `Deleted ${sends.count} old push sends and ${devices.count} disabled phones`,
        );
      }
      return count;
    } catch (error) {
      this.logger.error('Notification retention failed', error as Error);
      reportJobFailure('notification-retention', error);
      return 0;
    }
  }
}
