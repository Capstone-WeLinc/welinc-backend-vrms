import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Response } from 'express';
import type { AuthUser } from '../../../auth/account-check';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { PrismaService } from '../../../shared/prisma.service';
import { actorRoleName } from '../../notifications/actor-role-name';
import { resolvePeriod } from '../../reports/period';
import {
  Aborted,
  drain,
  EXPORT_ROW_CAP,
  exportError,
  PDF_ROW_CAP,
} from '../../reports/report-export.service';
import { buildReportPdf } from '../../reports/writers/pdf';
import { csvHeader, csvRows } from '../../reports/writers/csv';
import {
  manilaDate,
  manilaWall,
  type FileColumn,
  type FileRow,
} from '../../reports/writers/format';
import {
  auditData,
  auditExportedEvent,
  decodeCursor,
  encodeCursor,
  readChanges,
} from '../audit-events';
import type { AuditExportQueryDto, AuditFiltersDto } from './audit-log.dto';
import {
  AUDIT_COLUMNS,
  AUDIT_FROM,
  beforeCursorSql,
  filterSql,
  visibleSql,
  type AuditDbRow,
} from './audit-log-sql';
import { actorOf } from './audit-log.service';
import {
  CATEGORY_LABELS,
  FIELD_GROUPS,
  titleOf,
  whatChanged,
} from './audit-words';

export const AUDIT_EXPORT_BATCH = 1000;
export const AUDIT_MAX_RUNNING = 2;

const COLUMNS: FileColumn[] = [
  ['date', 'Date'],
  ['time', 'Time'],
  ['person', 'Person'],
  ['role', 'Role'],
  ['email', 'Email'],
  ['change', 'Change'],
  ['whatChanged', 'What changed'],
  ['plate', 'Plate'],
  ['model', 'Model'],
  ['ticket', 'Ticket'],
  ['garage', 'Garage'],
  ['reason', 'Reason'],
].map(([id, label]) => ({ id, label, type: 'text' }));

/** QA: the PDF is for reading, so it leaves out the columns a printout can do without. */
const PDF_COLUMNS = COLUMNS.filter(
  (c) => !['role', 'email', 'model'].includes(c.id),
);

/** One stored row as one line of the file (a run's rows each get their own). */
export function fileRow(row: AuditDbRow): FileRow {
  const actor = actorOf(row);
  const at = row.createdAt.toISOString();
  return {
    date: manilaDate(at),
    time: manilaWall(at).toISOString().slice(11, 19),
    person: actor.name,
    role: actor.role ? actorRoleName([actor.role]) : '',
    email: actor.email,
    change: titleOf(row.action),
    whatChanged: whatChanged(row.action, readChanges(row.changes)),
    plate: row.plate,
    model: row.model || null,
    ticket: row.repairNumber,
    garage: row.garageName,
    reason: row.note,
  };
}

/** Spec 0045, AC-15: the CSV of every stored row the filters match; QA: or a PDF of up to 2,000. */
@Injectable()
export class AuditLogExportService {
  private readonly logger = new Logger(AuditLogExportService.name);
  /** Counted in this replica */
  private running = 0;

  constructor(private readonly prisma: PrismaService) {}

  async export(
    query: AuditExportQueryDto,
    ability: AppAbility,
    user: AuthUser,
    res: Response,
    now = new Date(),
  ): Promise<void> {
    const period = resolvePeriod('custom', query.from, query.to, now);
    const lastDay = manilaDate(new Date(period.to.getTime() - 1).toISOString());
    const pdf = query.format === 'pdf';
    const fileName = `audit-log-${query.from}-to-${lastDay}.${pdf ? 'pdf' : 'csv'}`;
    const filters = await this.filtersInWords(query, lastDay);

    let rows: number | null = null;
    let outcome = 'failed: ERROR';
    let counted = false;
    try {
      if (this.running >= AUDIT_MAX_RUNNING) {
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
          const where = Prisma.sql`${visibleSql(ability)} AND ${filterSql(ability, query, period)}`;
          const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM ${AUDIT_FROM} WHERE ${where}`;
          rows = n;
          if (n > EXPORT_ROW_CAP) {
            throw exportError(
              HttpStatus.UNPROCESSABLE_ENTITY,
              'EXPORT_TOO_LARGE',
              'Narrow the filters: exports hold up to 100,000 rows.',
            );
          }
          if (pdf && n > PDF_ROW_CAP) {
            throw exportError(
              HttpStatus.UNPROCESSABLE_ENTITY,
              'PDF_TOO_MANY_ROWS',
              `PDF holds up to 2,000 rows. Use CSV for these ${n.toLocaleString('en-US')} rows.`,
            );
          }
          if (pdf) {
            await this.writePdf(tx, where, res, fileName, {
              filters,
              exported: `Exported by ${user.name}, ${manilaDate(now.toISOString())}`,
              rows: n,
            });
          } else await this.write(tx, where, res, fileName);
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
      // Once headers are out the status can't change: cut the response instead.
      // A client that is gone gets nothing to answer
      if (res.headersSent || error instanceof Aborted) {
        res.destroy();
        if (!(error instanceof Aborted)) {
          this.logger.error('Audit log export failed', error as Error);
        }
        return;
      }
      throw error;
    } finally {
      if (counted) this.running -= 1;
      await this.audit(user, { filters, rows, fileName, outcome });
    }
  }

  private async write(
    tx: Prisma.TransactionClient,
    where: Prisma.Sql,
    res: Response,
    fileName: string,
  ) {
    let gone = false;
    res.on('close', () => {
      if (!res.writableFinished) gone = true;
    });
    const check = () => {
      if (gone || res.destroyed) throw new Aborted();
    };
    check();
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.write(csvHeader(COLUMNS));

    let cursor: string | null = null;
    do {
      check();
      const after: Prisma.Sql = cursor
        ? beforeCursorSql(decodeCursor(cursor))
        : Prisma.sql`TRUE`;
      const batch: AuditDbRow[] = await tx.$queryRaw<AuditDbRow[]>`
        SELECT ${AUDIT_COLUMNS} FROM ${AUDIT_FROM}
        WHERE ${where} AND ${after}
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT ${AUDIT_EXPORT_BATCH}`;
      res.write(csvRows(COLUMNS, batch.map(fileRow)));
      await drain(res, res);
      cursor =
        batch.length === AUDIT_EXPORT_BATCH
          ? encodeCursor(batch[batch.length - 1])
          : null;
    } while (cursor);
    check();
    res.end();
  }

  /** The whole PDF is built before anything is sent, so a failure still answers with a status. */
  private async writePdf(
    tx: Prisma.TransactionClient,
    where: Prisma.Sql,
    res: Response,
    fileName: string,
    facts: { filters: string; exported: string; rows: number },
  ) {
    const rows: FileRow[] = [];
    let cursor: string | null = null;
    do {
      if (res.destroyed) throw new Aborted();
      const after: Prisma.Sql = cursor
        ? beforeCursorSql(decodeCursor(cursor))
        : Prisma.sql`TRUE`;
      const batch: AuditDbRow[] = await tx.$queryRaw<AuditDbRow[]>`
        SELECT ${AUDIT_COLUMNS} FROM ${AUDIT_FROM}
        WHERE ${where} AND ${after}
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT ${AUDIT_EXPORT_BATCH}`;
      rows.push(...batch.map(fileRow));
      cursor =
        batch.length === AUDIT_EXPORT_BATCH
          ? encodeCursor(batch[batch.length - 1])
          : null;
    } while (cursor);
    const bytes = await buildReportPdf({
      title: 'Audit log',
      filters: facts.filters,
      exported: facts.exported,
      summary: [
        { label: 'Changes', value: facts.rows.toLocaleString('en-US') },
      ],
      columns: PDF_COLUMNS,
      rows,
      totals: null,
    });
    if (res.destroyed) throw new Aborted();
    res.status(200);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.end(Buffer.from(bytes));
  }

  /** The filters as the "Audit log exported" row keeps them: people by count and search as "Search used", never a name. */
  private async filtersInWords(
    query: AuditFiltersDto,
    lastDay: string,
  ): Promise<string> {
    const words = [`${query.from} to ${lastDay}`];
    const q = query.q?.trim();
    // The typed text is left out: it may hold a name that an account erasure can't find
    if (q && q.length >= 2) words.push('Search used');
    if (query.people?.length) {
      const n = query.people.length;
      words.push(`${n} ${n === 1 ? 'person' : 'people'}`);
    }
    if (query.change?.length) {
      const labels = query.change.map((value) =>
        value === 'WORTH_CHECKING'
          ? 'Worth checking'
          : ((CATEGORY_LABELS as Record<string, string>)[value] ??
            titleOf(value)),
      );
      words.push(`Change: ${labels.join(', ')}`);
    }
    if (query.role) words.push(`Role: ${actorRoleName([query.role])}`);
    if (query.garageId) {
      const garage = await this.prisma.garage.findUnique({
        where: { id: query.garageId },
        select: { name: true },
      });
      words.push(`Garage: ${garage?.name ?? 'unknown'}`);
    }
    if (query.vehicleId) {
      const vehicle = await this.prisma.vehicle.findUnique({
        where: { id: query.vehicleId },
        select: { plateNumber: true },
      });
      words.push(`Truck: ${vehicle?.plateNumber ?? 'unknown'}`);
    }
    const ticket = query.ticket?.trim();
    if (ticket && ticket.length >= 2) words.push(`Ticket: ${ticket}`);
    if (query.field) {
      words.push(`Field: ${FIELD_GROUPS[query.field]?.label ?? query.field}`);
    }
    if (query.reason) {
      words.push(query.reason === 'yes' ? 'Has a reason' : 'No reason given');
    }
    return words.join('; ');
  }

  /** One row per attempt, outside the read only transaction. */
  private async audit(
    user: AuthUser,
    facts: Parameters<typeof auditExportedEvent>[0],
  ) {
    try {
      await this.prisma.auditLog.create({
        data: auditData(user, auditExportedEvent(facts), new Date()),
      });
    } catch (error) {
      this.logger.error('Could not write the export audit row', error as Error);
    }
  }
}
