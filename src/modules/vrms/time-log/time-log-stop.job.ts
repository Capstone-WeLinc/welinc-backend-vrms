import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { reportJobFailure } from '../../../monitoring/job-failure';
import { PrismaService } from '../../../shared/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { auditData, SYSTEM_ACTOR, timeAutoStoppedEvent } from '../audit-events';

/** `17:00` in Philippine time. */
const clockTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Manila',
  hour: '2-digit',
  minute: '2-digit',
});

/**
 * A shift end is a whole 5 minutes of the day (the setting's steps); an overtime limit counts
 * from the tap, to the millisecond.
 */
export function capReason(capAt: Date): 'SHIFT_END' | 'OVERTIME_CAP' {
  return capAt.getTime() % 300_000 === 0 ? 'SHIFT_END' : 'OVERTIME_CAP';
}

/**
 * Spec 0039, AC-17: every minute, ends the clocks whose cap has passed, at the cap. Each entry is
 * claimed by one update of a still running row, so two replicas never stop one twice.
 */
@Injectable()
export class TimeLogStopJob {
  private readonly logger = new Logger(TimeLogStopJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron('0 * * * * *', { timeZone: 'Asia/Manila' })
  async run(now = new Date()): Promise<number> {
    let stopped = 0;
    try {
      const due = await this.prisma.timeEntry.findMany({
        where: { endedAt: null, removedAt: null, capAt: { lte: now } },
        include: { mechanic: { select: { name: true, authUserId: true } } },
      });
      for (const entry of due) {
        stopped += await this.prisma.$transaction(async (tx) => {
          const { count } = await tx.timeEntry.updateMany({
            where: { id: entry.id, endedAt: null, removedAt: null },
            data: {
              endedAt: entry.capAt,
              endReason: capReason(entry.capAt),
              endSource: 'SYSTEM',
            },
          });
          if (count === 0) return 0;
          // The audit row's trigger tells open pages (spec 0037)
          await tx.auditLog.create({
            data: {
              repairTicketId: entry.repairTicketId,
              ...auditData(
                SYSTEM_ACTOR,
                timeAutoStoppedEvent(entry.mechanic.name, entry.capAt),
                now,
              ),
            },
          });
          await this.notifications.notify(tx, { userId: null, name: 'VRMS' }, [
            {
              type: 'timelog.auto_stopped',
              ticketId: entry.repairTicketId,
              data: {
                recipientUserId: entry.mechanic.authUserId,
                stoppedAt: clockTime.format(entry.capAt),
              },
            },
          ]);
          return 1;
        });
      }
      if (stopped > 0)
        this.logger.log(`Stopped ${stopped} clocks at their cap`);
    } catch (error) {
      this.logger.error('Time log stop failed', error as Error);
      reportJobFailure('time-log-stop', error);
    }
    return stopped;
  }
}
