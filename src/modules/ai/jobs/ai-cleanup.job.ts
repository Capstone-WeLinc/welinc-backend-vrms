import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { reportJobFailure } from '../../../monitoring/job-failure';
import { SettingsService } from '../../../settings/settings.service';
import { PrismaService } from '../../../shared/prisma.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const DONE_JOB_DAYS = 7;

/** Spec 0042, AC-5: nightly, delete old call rows and finished jobs. Safe on every replica. */
@Injectable()
export class AiCleanupJob {
  private readonly logger = new Logger(AiCleanupJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  @Cron('0 20 3 * * *', { timeZone: 'Asia/Manila' })
  async run(): Promise<void> {
    const now = new Date();
    try {
      await this.settings.load();
      const days = this.settings.get('ai.usage_log_days');
      const before = (age: number) => new Date(now.getTime() - age * DAY_MS);
      await this.prisma.aiCall.deleteMany({
        where: { createdAt: { lt: before(days) } },
      });
      await this.prisma.aiJob.deleteMany({
        where: { status: 'DONE', updatedAt: { lt: before(DONE_JOB_DAYS) } },
      });
    } catch (err) {
      this.logger.warn(
        `AI cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      reportJobFailure('ai-cleanup', err);
    }
  }
}
