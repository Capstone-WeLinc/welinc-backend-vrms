import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma, type ReportSubscription } from '@prisma/client';
import { GarageAccess } from '../../auth/permissions/garage-access.service';
import { PermissionsService } from '../../auth/permissions/permissions.service';
import { reportJobFailure } from '../../monitoring/job-failure';
import { SettingsService } from '../../settings/settings.service';
import { PrismaService } from '../../shared/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { auditData, reportSentEvent, SYSTEM_ACTOR } from '../vrms/audit-events';
import { buildContext, canRunReport } from './report-context';
import { tileRatio, withRatio } from './due-result';
import { countRows } from './report-query';
import { findReport } from './report-registry';
import type { ReportDefinition } from './report-types';
import { filtersInWords } from './report-words';
import type { SavedFilters } from './saved-reports.service';
import { pausedNotice } from './subscription-notices';
import { durationText } from './writers/format';
import {
  coversFor,
  coveredPeriod,
  nextSlot,
  optionsOf,
  periodLabel,
} from './subscription-schedule';
import { withoutPeriod } from './subscriptions.service';
import { manilaDate } from './writers/format';

// Spec 0041, AC-36 to AC-39: every 5 minutes, the due subscriptions. Each one is claimed with
// FOR UPDATE SKIP LOCKED and its next run moves in the same transaction as the send, so two
// replicas never send twice.

export const SUBSCRIPTIONS_MS = 5 * 60 * 1000;
/** Subscriptions handled per run; the rest wait for the next run. */
const BATCH = 200;
const DAY_MS = 86_400_000;

type Outcome = 'sent' | 'skipped' | 'paused' | 'none';

const pesos = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'PHP',
});

/** A summary value as a message shows it. */
export function tileValue(value: number | string | null, type: string): string {
  if (value === null) return 'none';
  // Spec 0049, AC-24: a text tile (the top reason) and a duration in minutes
  if (typeof value === 'string') return value;
  if (type === 'duration') return durationText(value);
  if (type === 'peso') return pesos.format(value);
  if (type === 'percent') return `${value}%`;
  return value.toLocaleString('en-US');
}

/** The query a send runs: the stored filters, with the covered period in place of any period. */
export function sendQuery(
  def: ReportDefinition,
  row: ReportSubscription,
  saved: { filters: unknown; columns: unknown; sort: unknown } | null,
  period: { from: Date; to: Date },
): Record<string, string> {
  const query: Record<string, string> = withoutPeriod(
    (saved?.filters ?? row.filters ?? {}) as SavedFilters,
  );
  if (saved) {
    const sort = saved.sort as { column: string; dir: string };
    query.cols = (saved.columns as string[]).join(',');
    query.sort = sort.column;
    query.dir = sort.dir;
  }
  if (def.filters.includes('period')) {
    query.period = 'custom';
    query.from = manilaDate(period.from.toISOString());
    query.to = manilaDate(period.to.toISOString());
  }
  // AC-35: repair costs are grouped by the cadence
  if (def.filters.includes('group')) {
    query.group = row.frequency === 'YEARLY' ? 'year' : 'month';
  }
  return query;
}

@Injectable()
export class ReportSubscriptionsJob {
  private readonly logger = new Logger(ReportSubscriptionsJob.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly permissions: PermissionsService,
    private readonly notifications: NotificationsService,
    private readonly garages: GarageAccess,
  ) {}

  @Interval(SUBSCRIPTIONS_MS)
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.run();
    } catch (error) {
      this.logger.error('Report subscriptions failed', error as Error);
      reportJobFailure('report-subscriptions', error);
    } finally {
      this.running = false;
    }
  }

  /** Answers how many reports this run sent. */
  async run(now = new Date()): Promise<number> {
    // A cold matrix would read as everyone having lost access
    await this.permissions.ensureFresh();
    const seen: string[] = [];
    let sent = 0;
    while (seen.length < BATCH) {
      let claimed: ReportSubscription | null = null;
      try {
        const outcome = await this.prisma.$transaction(async (tx) => {
          claimed = await this.claim(tx, now, seen);
          return claimed ? this.handle(tx, claimed, now) : null;
        });
        if (!claimed) break;
        if (outcome === 'sent') sent++;
      } catch (error) {
        if (!claimed) throw error;
        await this.failed(claimed, error, now);
      }
      seen.push((claimed as ReportSubscription).id);
    }
    if (sent) this.logger.log(`Sent ${sent} report subscriptions`);
    return sent;
  }

  /** One due row nobody else holds; paused rows too, so they resume once access is back. */
  private async claim(
    tx: Prisma.TransactionClient,
    now: Date,
    seen: string[],
  ): Promise<ReportSubscription | null> {
    const skip = seen.length
      ? Prisma.sql`AND id::text <> ALL(${seen})`
      : Prisma.empty;
    const [found] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM report_subscriptions
      WHERE next_run_at <= ${now} ${skip}
      ORDER BY next_run_at, id
      LIMIT 1
      FOR UPDATE SKIP LOCKED`;
    return found
      ? tx.reportSubscription.findUnique({ where: { id: found.id } })
      : null;
  }

  private async handle(
    tx: Prisma.TransactionClient,
    row: ReportSubscription,
    now: Date,
  ): Promise<Outcome> {
    const hour = this.settings.get('reports.subscription_hour');
    const nextRunAt = nextSlot(row.frequency, hour, now, optionsOf(row));
    const move = (data: Prisma.ReportSubscriptionUpdateInput = {}) =>
      tx.reportSubscription.update({
        where: { id: row.id },
        data: { ...data, nextRunAt },
      });

    const def = findReport(row.reportKey);
    const saved = row.savedReportId
      ? await tx.savedReport.findUnique({ where: { id: row.savedReportId } })
      : null;
    if (!def || (row.savedReportId && !saved)) {
      await move();
      return 'none';
    }
    const name = saved?.name ?? def.title;

    // AC-37 and AC-38: the subscriber's rights as they are now
    const person = await tx.vrmsPerson.findUnique({
      where: { authUserId: row.userId },
    });
    const active = !!person && person.isActive && !person.deleted;
    // Spec 0046, AC-21: the garages the subscriber has at send time
    const subscriber = {
      sub: row.userId,
      roles: (person?.roles ?? []).map((role) => ({ role, system: 'VRMS' })),
    };
    const garageIds = await this.garages.forPerson(
      row.userId,
      this.permissions.keysOfUser(subscriber),
    );
    const ability = this.permissions.abilityFor(subscriber, garageIds);
    const hidden = !!saved && !saved.shared && saved.ownerUserId !== row.userId;
    if (!active || hidden || !canRunReport(def, ability)) {
      if (row.pausedAt) {
        await move();
        return 'none';
      }
      await move({
        pausedAt: now,
        pausedReason: active ? 'NO_ACCESS' : 'DEACTIVATED',
      });
      if (active) {
        await pausedNotice(
          this.notifications,
          tx,
          row,
          name,
          'You no longer have access to it.',
        );
      }
      return 'paused';
    }

    const period = coveredPeriod(row.frequency, hour, now, optionsOf(row));
    const resumed = { pausedAt: null, pausedReason: null };
    // AC-39: once per period
    if (
      row.lastPeriodFrom?.getTime() === period.from.getTime() &&
      row.lastPeriodTo?.getTime() === period.to.getTime()
    ) {
      await move(resumed);
      return 'none';
    }
    const done = {
      ...resumed,
      lastPeriodFrom: period.from,
      lastPeriodTo: period.to,
    };

    const ctx = buildContext(
      def,
      sendQuery(def, row, saved, period),
      ability,
      row.userId,
      now,
      this.settings.get('tickets.due_soon_hours'),
      {
        minSamples: this.settings.get('knowledge.min_samples'),
        gapPercent: this.settings.get('timelog.entered_gap_flag_percent'),
      },
    );
    const rows = await countRows(tx, def, ctx);
    if (rows === 0 && row.skipWhenEmpty) {
      await move(done);
      return 'skipped';
    }
    const summary = await def.summarize(tx, ctx);
    const tiles = ctx.summary.map((s) => ({
      label: s.label,
      value: tileValue(summary[s.id] ?? null, s.type),
      ratio: tileRatio(s, summary),
    }));
    // What the message and the email list; the headline keeps the percent alone
    const listed = tiles.map((t) => ({
      label: t.label,
      value: withRatio(t.value, t.ratio),
    }));

    const from = ctx.period && manilaDate(ctx.period.from.toISOString());
    const to =
      ctx.period &&
      manilaDate(new Date(ctx.period.to.getTime() - DAY_MS).toISOString());
    const covered = from ? `${from} to ${to}` : manilaDate(now.toISOString());
    const first = tiles[0];
    const headline =
      rows === 0
        ? def.key === 'overdue-tickets'
          ? 'Nothing overdue today'
          : 'Nothing to report'
        : first
          ? `${first.value} ${first.label.toLowerCase()}`
          : `${rows} rows`;
    const message = [
      rows === 0
        ? headline
        : listed.map((t) => `${t.label}: ${t.value}`).join(', '),
      coversFor(def.dateBasis, row.frequency, optionsOf(row)) ??
        `As of ${covered}`,
    ].join('. ');

    await this.notifications.notify(tx, { userId: null, name: 'VRMS' }, [
      {
        type: 'report.ready',
        data: {
          recipientUserId: row.userId,
          subscriptionId: row.id,
          reportKey: def.key,
          reportName: name,
          savedReportId: row.savedReportId,
          headline,
          summary: message,
          covered,
          periodLabel: periodLabel(row.frequency, ctx.period, now),
          // The period for the link; a snapshot report has none
          from,
          to: ctx.period ? manilaDate(ctx.period.to.toISOString()) : null,
          filters: await filtersInWords(this.prisma, def, ctx),
          tiles: JSON.stringify(listed),
        },
      },
    ]);
    await move({ ...done, lastSentAt: now });
    await tx.auditLog.create({
      data: auditData(
        SYSTEM_ACTOR,
        reportSentEvent({
          report: def.key,
          savedReportId: row.savedReportId,
          frequency: row.frequency,
          period: covered,
          rows,
          recipients: 1,
          outcome: 'ok',
        }),
        now,
      ),
    });
    return 'sent';
  }

  /** A send that threw: one failed REPORT_SENT row, and the next slot, not a retry storm. */
  private async failed(row: ReportSubscription, error: unknown, now: Date) {
    this.logger.error(`Report subscription ${row.id} failed`, error as Error);
    reportJobFailure('report-subscriptions', error);
    const hour = this.settings.get('reports.subscription_hour');
    const period = coveredPeriod(row.frequency, hour, now, optionsOf(row));
    await this.prisma.$transaction([
      this.prisma.reportSubscription.updateMany({
        where: { id: row.id },
        data: { nextRunAt: nextSlot(row.frequency, hour, now, optionsOf(row)) },
      }),
      this.prisma.auditLog.create({
        data: auditData(
          SYSTEM_ACTOR,
          reportSentEvent({
            report: row.reportKey,
            savedReportId: row.savedReportId,
            frequency: row.frequency,
            period: manilaDate(period.from.toISOString()),
            rows: null,
            recipients: 0,
            outcome: 'failed',
          }),
          now,
        ),
      }),
    ]);
  }
}
