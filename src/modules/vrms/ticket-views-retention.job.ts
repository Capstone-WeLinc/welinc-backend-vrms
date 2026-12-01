import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { reportJobFailure } from '../../monitoring/job-failure';
import { PrismaService } from '../../shared/prisma.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Spec 0037, AC-17: a finished ticket's views go this long after it closed or was cancelled. */
export const FINISHED_VIEWS_DAYS = 30;
/** AC-17: a view nobody has refreshed for this long goes, whatever the ticket's state. */
export const STALE_VIEWS_DAYS = 180;

/**
 * Spec 0037, AC-17: every night, after the notification retention, deletes `ticket_views` rows of
 * tickets closed or cancelled more than 30 days ago (a cancelled ticket also sets `closed_at`) and
 * rows last seen more than 180 days ago. One statement, so two replicas at once only delete the
 * same rows.
 */
@Injectable()
export class TicketViewsRetentionJob {
  private readonly logger = new Logger(TicketViewsRetentionJob.name);

  constructor(private readonly prisma: PrismaService) {}

  @Cron('0 50 3 * * *', { timeZone: 'Asia/Manila' })
  async run(now = new Date()): Promise<number> {
    try {
      const finished = new Date(now.getTime() - FINISHED_VIEWS_DAYS * DAY_MS);
      const stale = new Date(now.getTime() - STALE_VIEWS_DAYS * DAY_MS);
      const count = await this.prisma.$executeRaw`
        DELETE FROM ticket_views v
        USING repair_tickets t
        WHERE t.id = v.repair_ticket_id
          AND (
            (t.repair_status IN ('CLOSED', 'CANCELLED') AND t.closed_at < ${finished})
            OR v.last_seen_at < ${stale}
          )
      `;
      if (count > 0) this.logger.log(`Deleted ${count} old ticket views`);
      return count;
    } catch (error) {
      this.logger.error('Ticket views retention failed', error as Error);
      reportJobFailure('ticket-views-retention', error);
      return 0;
    }
  }
}
