import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';
import {
  allowedColumns,
  allowedSummary,
  buildContext,
  canRunReport,
  scopeSql,
  type ReportQuery,
} from './report-context';
import { tileRatio } from './due-result';
import { nextSlot } from './subscription-schedule';
import { findReport, REPORT_DEFINITIONS } from './report-registry';
import { countRows, pageRows } from './report-query';
import type { ReportDefinition } from './report-types';

// Spec 0041: catalog and preview. Rights are applied here and in report-context, never on the web.

@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  /** AC-31: only the reports the caller can run, with the columns they may see. */
  catalog(ability: AppAbility, now = new Date()) {
    const hour = this.settings.get('reports.subscription_hour');
    return REPORT_DEFINITIONS.filter((d) => canRunReport(d, ability)).map(
      (d) => ({
        key: d.key,
        title: d.title,
        description: d.description,
        group: d.group,
        dateBasis: d.dateBasis,
        filters: d.filters,
        columns: allowedColumns(d, ability).map((c) => ({
          id: c.id,
          label: c.label,
          type: c.type,
          default: c.default,
          sortable: c.sortable,
        })),
        sortKeys: allowedColumns(d, ability)
          .filter((c) => c.sortable)
          .map((c) => c.id),
        defaultSort: d.defaultSort,
        summary: allowedSummary(d, ability).map(
          ({ id, label, type, drill }) => ({
            id,
            label,
            type,
            ...(drill && { drill }),
          }),
        ),
        frequencies: d.frequencies,
        // When a schedule made now would first send, per frequency (AC-36)
        nextRuns: Object.fromEntries(
          d.frequencies.map((f) => [f, nextSlot(f, hour, now).toISOString()]),
        ),
      }),
    );
  }

  /**
   * The choices of the "Verified by" filter: whoever closed a ticket the caller may read, under
   * the name their latest close carries.
   */
  async verifiers(ability: AppAbility, userId: string) {
    const rows = await this.prisma.$queryRaw<{ id: string; name: string }[]>`
      SELECT DISTINCT ON (t.verified_by_user_id)
        t.verified_by_user_id::text AS "id", t.verified_by_name AS "name"
      FROM repair_tickets t
      WHERE t.verified_by_user_id IS NOT NULL AND t.verified_by_name IS NOT NULL
        AND ${scopeSql(ability, userId)}
      ORDER BY t.verified_by_user_id, t.verified_at DESC NULLS LAST`;
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 404 for an unknown key. */
  known(key: string): ReportDefinition {
    const def = findReport(key);
    if (!def) throw new NotFoundException('No such report.');
    return def;
  }

  /** 404 for an unknown key, 403 without the report's keys (AC-31). */
  definition(key: string, ability: AppAbility): ReportDefinition {
    const def = this.known(key);
    if (!canRunReport(def, ability)) {
      throw new ForbiddenException('You do not have permission to do that.');
    }
    return def;
  }

  /**
   * One page, the count and the summary in one read only transaction, so they agree (AC-15).
   * Prisma has no read only option, so the first statement sets it.
   */
  async preview(
    key: string,
    query: ReportQuery,
    ability: AppAbility,
    userId: string,
    now = new Date(),
  ) {
    const def = this.definition(key, ability);
    const ctx = buildContext(
      def,
      query,
      ability,
      userId,
      now,
      this.settings.get('tickets.due_soon_hours'),
      {
        minSamples: this.settings.get('knowledge.min_samples'),
        gapPercent: this.settings.get('timelog.entered_gap_flag_percent'),
      },
    );

    const { rows, total, summary, totalsRow, breakdown } =
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET TRANSACTION READ ONLY`;
          const total = await countRows(tx, def, ctx);
          const rows = total > 0 ? await pageRows(tx, def, ctx) : [];
          const summary = await def.summarize(tx, ctx);
          const totalsRow = def.totals ? await def.totals(tx, ctx) : null;
          const breakdown = def.breakdown ? await def.breakdown(tx, ctx) : null;
          return { rows, total, summary, totalsRow, breakdown };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );

    const ids = ctx.columns.map((c) => c.id);
    return {
      key: def.key,
      columns: ctx.columns.map(({ id, label, type }) => ({ id, label, type })),
      hiddenForRole: ctx.hiddenForRole,
      ignored: ctx.ignored,
      sort: ctx.sort,
      rows: rows.map((r) => ({
        ...Object.fromEntries(ids.map((id) => [id, r[id] ?? null])),
        ...(r.ticketUuid ? { ticketUuid: r.ticketUuid } : {}),
      })),
      total,
      page: ctx.page,
      limit: ctx.limit,
      summary: ctx.summary.map((s) => {
        const ratio = tileRatio(s, summary);
        return {
          id: s.id,
          label: s.label,
          type: s.type,
          ...(s.drill && { drill: s.drill }),
          ...(ratio && { ratio }),
          value: summary[s.id] ?? null,
        };
      }),
      totalsRow:
        totalsRow &&
        Object.fromEntries(ids.map((id) => [id, totalsRow[id] ?? null])),
      // Spec 0049, AC-24: present only on a report that has one
      ...(breakdown && { breakdown }),
    };
  }
}
