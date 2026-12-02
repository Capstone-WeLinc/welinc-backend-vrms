import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { reportJobFailure } from '../../monitoring/job-failure';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';
import { dueSoonAt } from '../vrms/due-dates';
import { OPEN_STATUSES } from '../vrms/ticket-statuses';

/**
 * Spec 0038, 0002 AC-21: a ticket in Pending approval, or whose shop job has its return date, is
 * back from the shop and waits on paperwork, not a deadline. Left out of the select and the claims.
 */
const ALERTED_STATUSES: string[] = OPEN_STATUSES.filter(
  (s) => s !== 'PENDING_APPROVAL',
);
const NOT_BACK_FROM_SHOP = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM outsourced_jobs j
  WHERE j.repair_ticket_id = repair_tickets.id
    AND j.state::text IN ('AT_SHOP', 'AWAITING_APPROVAL')
    AND j.returned_at IS NOT NULL)`;
import { NotificationsService } from './notifications.service';

export const DUE_ALERTS_MS = 5 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** Tickets looked at per run; the rest wait for the next run. */
const BATCH = 200;

type Candidate = {
  id: string;
  dueAt: Date;
  createdAt: Date;
  repairStatus: (typeof OPEN_STATUSES)[number];
};

export type DueAlertKind = 'due_soon' | 'overdue';

/**
 * Which alert a ticket owes now, if any (spec 0031, AC-4), with spec 0030's rules: overdue once
 * now is past `dueAt` (the Overdue chip), Due soon inside the window `dueSoonAt` gives (the Due
 * soon chip). The markers say which alerts were already sent for this `dueAt`.
 */
export function owedAlert(
  ticket: Candidate & {
    dueSoonAlertedFor: Date | null;
    overdueAlertedFor: Date | null;
  },
  dueSoonHours: number,
  now: Date,
): DueAlertKind | null {
  const due = ticket.dueAt.getTime();
  if (due < now.getTime()) {
    return ticket.overdueAlertedFor?.getTime() === due ? null : 'overdue';
  }
  const soon = dueSoonAt(ticket, dueSoonHours);
  if (!soon || soon.getTime() > now.getTime()) return null;
  return ticket.dueSoonAlertedFor?.getTime() === due ? null : 'due_soon';
}

/**
 * Spec 0031, AC-4: every 5 minutes, the Due soon and overdue alerts. A ticket alerts at most once
 * per due date for each kind: the claim is one atomic update of its marker, so two runs or two
 * replicas never double an alert, a new date can alert again and a cleared one stops. The raw
 * update leaves `updatedAt` alone, so an open edit dialog never turns stale because of it.
 */
@Injectable()
export class DueAlertsJob {
  private readonly logger = new Logger(DueAlertsJob.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
  ) {}

  @Interval(DUE_ALERTS_MS)
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.run();
    } catch (error) {
      this.logger.error('Due date alerts failed', error as Error);
      reportJobFailure('due-alerts', error);
    } finally {
      this.running = false;
    }
  }

  /** Answers how many alerts this run claimed. */
  async run(now = new Date()): Promise<number> {
    const hours = this.settings.get('tickets.due_soon_hours');
    const horizon = new Date(now.getTime() + hours * HOUR_MS);
    const rows = await this.prisma.$queryRaw<
      (Candidate & {
        dueSoonAlertedFor: Date | null;
        overdueAlertedFor: Date | null;
      })[]
    >`
      SELECT id, due_at AS "dueAt", created_at AS "createdAt",
             repair_status AS "repairStatus",
             due_soon_alerted_for AS "dueSoonAlertedFor",
             overdue_alerted_for AS "overdueAlertedFor"
      FROM repair_tickets
      WHERE repair_status::text = ANY(${ALERTED_STATUSES})
        AND ${NOT_BACK_FROM_SHOP}
        AND due_at IS NOT NULL
        AND due_at <= ${horizon}
        AND ((due_at < ${now} AND overdue_alerted_for IS DISTINCT FROM due_at)
          OR (due_at >= ${now} AND due_soon_alerted_for IS DISTINCT FROM due_at))
      ORDER BY due_at, id
      LIMIT ${BATCH}
    `;
    let sent = 0;
    for (const row of rows) {
      const kind = owedAlert(row, hours, now);
      if (kind && (await this.claim(row, kind))) sent++;
    }
    if (sent) this.logger.log(`Sent ${sent} due date alerts`);
    return sent;
  }

  /**
   * The claim and its notifications in one transaction: the marker moves only if this run is the
   * first for this date, and a failed notify rolls the claim back so the next run tries again.
   * Overdue also stamps the Due soon marker, so a late ticket never gets a Due soon after it.
   * The date check is at millisecond precision, the precision a JS date carries.
   */
  private claim(row: Candidate, kind: DueAlertKind): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const claimed =
        kind === 'overdue'
          ? await tx.$queryRaw<{ id: string }[]>`
              UPDATE repair_tickets
              SET overdue_alerted_for = due_at, due_soon_alerted_for = due_at
              WHERE id = ${row.id}::uuid
                AND date_trunc('milliseconds', due_at) = ${row.dueAt}
                AND repair_status::text = ANY(${ALERTED_STATUSES})
        AND ${NOT_BACK_FROM_SHOP}
                AND overdue_alerted_for IS DISTINCT FROM due_at
              RETURNING id
            `
          : await tx.$queryRaw<{ id: string }[]>`
              UPDATE repair_tickets
              SET due_soon_alerted_for = due_at
              WHERE id = ${row.id}::uuid
                AND date_trunc('milliseconds', due_at) = ${row.dueAt}
                AND repair_status::text = ANY(${ALERTED_STATUSES})
        AND ${NOT_BACK_FROM_SHOP}
                AND due_soon_alerted_for IS DISTINCT FROM due_at
              RETURNING id
            `;
      if (!claimed.length) return false;
      await this.notifications.notify(tx, { userId: null, name: 'VRMS' }, [
        { type: `ticket.${kind}`, ticketId: row.id },
      ]);
      return true;
    });
  }
}
