import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { PassThrough, type Writable } from 'node:stream';
import type { AuthUser } from '../../auth/account-check';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';
import {
  actorFields,
  auditData,
  reportExportedEvent,
} from '../vrms/audit-events';
import {
  buildContext,
  holdsAll,
  rerunQuery,
  type ReportQuery,
} from './report-context';
import { tileRatio, withRatio } from './due-result';
import { countIssues, ISSUE_COLUMNS, issueBatch } from './report-issues';
import {
  batchRows,
  countRows,
  EXPORT_BATCH,
  type Cursor,
} from './report-query';
import { ReportsService } from './reports.service';
import { SavedReportsService } from './saved-reports.service';
import type { ReportContext, ReportDefinition } from './report-types';
import { fileName, filtersInWords } from './report-words';
import { csvHeader, csvRows } from './writers/csv';
import { manilaDateTime, type FileRow } from './writers/format';
import { buildReportPdf, pdfCell, type PdfContent } from './writers/pdf';
import { XlsxFile } from './writers/xlsx';

// Spec 0041, AC-18 to AC-25: the file holds the preview's rows, columns, sort and money rules,
// streamed from one read only transaction. Files are never stored.

export const PDF_ROW_CAP = 2000;
export const EXPORT_ROW_CAP = 100_000;
export const MAX_RUNNING = 3;

export const FORMATS = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
} as const;
export type ExportFormat = keyof typeof FORMATS;

export function exportError(status: number, code: string, message: string) {
  return new HttpException({ statusCode: status, code, message }, status);
}

export class Aborted extends Error {}

/** Waits until the stream takes more, or the client is gone. */
export async function drain(out: Writable, res: Response) {
  if (!out.writableNeedDrain) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      out.off('drain', done);
      res.off('close', done);
      resolve();
    };
    out.on('drain', done);
    res.on('close', done);
  });
}

@Injectable()
export class ReportExportService {
  private readonly logger = new Logger(ReportExportService.name);
  /** Counted in this replica (AC-24) */
  private running = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly reports: ReportsService,
    private readonly saved: SavedReportsService,
  ) {}

  async export(
    key: string,
    query: ReportQuery,
    ability: AppAbility,
    user: AuthUser,
    res: Response,
    now = new Date(),
  ): Promise<void> {
    const def = this.reports.definition(key, ability);
    const format = query.format as ExportFormat;
    if (!Object.hasOwn(FORMATS, format ?? '')) {
      throw new BadRequestException({
        code: 'BAD_FORMAT',
        message: 'format is csv, xlsx or pdf.',
      });
    }
    // The whole result, so the preview's paging is not read
    const ctx = buildContext(
      def,
      { ...query, page: undefined, limit: undefined },
      ability,
      user.sub,
      now,
      this.settings.get('tickets.due_soon_hours'),
      {
        minSamples: this.settings.get('knowledge.min_samples'),
        gapPercent: this.settings.get('timelog.entered_gap_flag_percent'),
      },
    );
    // AC-23 and AC-25: an export of a saved report is named and logged as it
    const saved = query.savedId
      ? await this.saved.visible(query.savedId, user.sub, ability)
      : null;
    if (saved && saved.row.reportKey !== def.key) {
      throw new NotFoundException('No such saved report.');
    }
    const savedName = saved?.row.name;
    const name = fileName(def, ctx, format, savedName);
    const words = await filtersInWords(this.prisma, def, ctx);

    let rows: number | null = null;
    let outcome = 'failed: ERROR';
    let counted = false;
    try {
      if (this.running >= MAX_RUNNING) {
        throw exportError(
          HttpStatus.TOO_MANY_REQUESTS,
          'EXPORT_BUSY',
          'Other exports are running. Try again in a minute.',
        );
      }
      this.running += 1;
      counted = true;
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET TRANSACTION READ ONLY`;
          rows = await countRows(tx, def, ctx);
          await this.checkCaps(tx, def, ctx, format, rows);
          await this.write(tx, def, ctx, format, ability, user, res, {
            name,
            words,
            rows,
            savedName,
          });
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
          timeout: 180_000,
          maxWait: 5_000,
        },
      );
      outcome =
        res.destroyed && !res.writableFinished ? 'failed: ABORTED' : 'ok';
    } catch (error) {
      const code =
        error instanceof Aborted
          ? 'ABORTED'
          : error instanceof HttpException
            ? ((error.getResponse() as { code?: string }).code ?? 'ERROR')
            : 'ERROR';
      outcome = `failed: ${code}`;
      // Once headers are out the status can't change: cut the response instead
      // A client that is gone gets nothing to answer
      if (res.headersSent || error instanceof Aborted) {
        res.destroy();
        if (!(error instanceof Aborted)) {
          this.logger.error(`Export of ${def.key} failed`, error as Error);
        }
        return;
      }
      throw error;
    } finally {
      if (counted) this.running -= 1;
      await this.audit(user, {
        report: def.key,
        format,
        filters: words,
        columns: ctx.columns.map((c) => c.label).join(', '),
        rows,
        fileName: name,
        outcome,
        query: rerunQuery(query, ctx),
        ...(saved && {
          savedReportId: saved.row.id,
          savedReportName: saved.row.name,
        }),
      });
    }
  }

  /** The caps run on count queries, before any byte is sent (AC-21, AC-22). */
  private async checkCaps(
    tx: Prisma.TransactionClient,
    def: ReportDefinition,
    ctx: ReportContext,
    format: ExportFormat,
    rows: number,
  ) {
    const tooLarge = () =>
      exportError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'EXPORT_TOO_LARGE',
        'Narrow the filters: exports hold up to 100,000 rows.',
      );
    if (rows > EXPORT_ROW_CAP) throw tooLarge();
    if (format === 'pdf' && rows > PDF_ROW_CAP) {
      throw exportError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'PDF_TOO_MANY_ROWS',
        `PDF holds up to 2,000 rows. Use Excel for these ${rows.toLocaleString('en-US')} rows.`,
      );
    }
    if (format === 'xlsx' && def.issuesSheet) {
      if ((await countIssues(tx, def, ctx)) > EXPORT_ROW_CAP) throw tooLarge();
    }
  }

  private async write(
    tx: Prisma.TransactionClient,
    def: ReportDefinition,
    ctx: ReportContext,
    format: ExportFormat,
    ability: AppAbility,
    user: AuthUser,
    res: Response,
    file: {
      name: string;
      words: string;
      rows: number;
      savedName?: string;
    },
  ) {
    let gone = false;
    res.on('close', () => {
      if (!res.writableFinished) gone = true;
    });
    const check = () => {
      if (gone || res.destroyed) throw new Aborted();
    };
    async function* batches() {
      let cursor: Cursor | null = null;
      do {
        check();
        const batch = await batchRows(tx, def, ctx, cursor);
        cursor = batch.next;
        yield batch.rows as FileRow[];
      } while (cursor);
    }

    const columns = ctx.columns.map(({ id, label, type }) => ({
      id,
      label,
      type,
    }));
    const totals = def.totals ? ((await def.totals(tx, ctx)) as FileRow) : null;
    const role = actorFields(user).actorRole ?? '';
    const by = `${user.name || user.email}${role ? ` (${role})` : ''}`;
    const at = manilaDateTime(ctx.now.toISOString());
    const send = () => {
      check();
      res.status(200);
      res.setHeader('Content-Type', FORMATS[format]);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${file.name}"`,
      );
      res.setHeader('Cache-Control', 'no-store');
    };

    if (format === 'pdf') {
      const rows: FileRow[] = [];
      for await (const batch of batches()) rows.push(...batch);
      const summary = await def.summarize(tx, ctx);
      const bytes = await buildReportPdf({
        title: def.title,
        filters: file.words,
        exported: `Exported by ${by}, ${at}`,
        summary: ctx.summary.map((s) => ({
          label: s.label,
          value: withRatio(
            pdfCell(summary[s.id] ?? null, s.type),
            tileRatio(s, summary),
          ),
        })),
        columns,
        rows,
        totals,
        breakdown: def.breakdown
          ? ((await def.breakdown(tx, ctx)) as PdfContent['breakdown'])
          : null,
      });
      send();
      res.end(Buffer.from(bytes));
      return;
    }

    send();
    if (format === 'csv') {
      res.write(csvHeader(columns));
      for await (const batch of batches()) {
        res.write(csvRows(columns, batch));
        await drain(res, res);
      }
      if (totals) res.write(csvRows(columns, [totals]));
      check();
      res.end();
      return;
    }

    const out = new PassThrough();
    out.pipe(res);
    // The client left: throw the rest away. The writer waits until its bytes are read, so without
    // this the export never ends and keeps its place among the running ones
    res.once('close', () => out.resume());
    const book = new XlsxFile(out);
    book.startSheet('Report', columns);
    for await (const batch of batches()) {
      book.rows(batch);
      await drain(out, res);
    }
    if (totals) book.rows([totals], true);
    if (def.issuesSheet) {
      book.startSheet('Issues', ISSUE_COLUMNS);
      let after: string | null = '';
      while (after !== null) {
        check();
        const batch = await issueBatch(tx, def, ctx, after, EXPORT_BATCH);
        book.rows(batch.rows);
        after = batch.next;
        await drain(out, res);
      }
    }
    // Spec 0049, AC-24: the breakdown as its own sheet, under the same filters
    if (def.breakdown) {
      check();
      const extra = await def.breakdown(tx, ctx);
      book.startSheet(extra.title, extra.columns);
      book.rows(extra.rows as FileRow[]);
    }
    const hidden = def.columns.filter((c) => !holdsAll(ability, c.requires));
    await book.finish([
      ['Report', def.title],
      ...(file.savedName
        ? [['Saved report', file.savedName] as [string, string]]
        : []),
      ['Filters', file.words],
      [
        'Columns hidden for your role',
        hidden.map((c) => c.label).join(', ') || 'None',
      ],
      ['Rows', String(file.rows)],
      ['Exported by', by],
      ['Exported at', at],
    ]);
  }

  /** One row per attempt, outside the read only transaction (AC-25). */
  private async audit(
    user: AuthUser,
    facts: Parameters<typeof reportExportedEvent>[0],
  ) {
    try {
      await this.prisma.auditLog.create({
        data: auditData(user, reportExportedEvent(facts), new Date()),
      });
    } catch (error) {
      this.logger.error('Could not write the export audit row', error as Error);
    }
  }
}
