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
  type ReportQuery,
} from './report-context';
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
  catalog(ability: AppAbility) {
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
      }),
    );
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
    );

    const { rows, total, summary, totalsRow } = await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const total = await countRows(tx, def, ctx);
        const rows = total > 0 ? await pageRows(tx, def, ctx) : [];
        const summary = await def.summarize(tx, ctx);
        const totalsRow = def.totals ? await def.totals(tx, ctx) : null;
        return { rows, total, summary, totalsRow };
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
      rows: rows.map((r) =>
        Object.fromEntries(ids.map((id) => [id, r[id] ?? null])),
      ),
      total,
      page: ctx.page,
      limit: ctx.limit,
      summary: ctx.summary.map((s) => ({
        id: s.id,
        label: s.label,
        type: s.type,
        ...(s.drill && { drill: s.drill }),
        value: summary[s.id] ?? null,
      })),
      totalsRow:
        totalsRow &&
        Object.fromEntries(ids.map((id) => [id, totalsRow[id] ?? null])),
    };
  }
}
