import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, type SavedReport } from '@prisma/client';
import type { AuthUser } from '../../auth/account-check';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  auditData,
  savedReportEvent,
  stampedAt,
  whoName,
  type AuditEventData,
} from '../vrms/audit-events';
import type {
  CreateSavedReportDto,
  SavedSortDto,
  UpdateSavedReportDto,
} from './dto/saved-report.dto';
import {
  allowedColumns,
  buildContext,
  canRunReport,
  holdsAll,
} from './report-context';
import { findReport } from './report-registry';
import type { ReportDefinition } from './report-types';
import { dropSubscriptions } from './subscription-notices';
import { ReportsService } from './reports.service';

// Spec 0041, AC-27 to AC-30, AC-33 and AC-34: reports saved under a name. A private one is its
// owner's alone; reports.manage acts only on shared ones. Ownership is by the caller's id.

export const SAVED_REPORT_LIMIT = 50;

export type SavedFilters = Record<string, string>;

const nameTaken = () =>
  new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: 'NAME_TAKEN',
    message: 'You already have a saved report with that name.',
  });

const stale = () =>
  new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: 'STALE',
    message: 'Someone changed this report. Reload to see their version.',
  });

const noSuch = () => new NotFoundException('No such saved report.');

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002';

/** JSON.stringify replacer: Postgres jsonb keeps keys in its own order, so compare with keys sorted. */
function sortedKeys(_key: string, value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

@Injectable()
export class SavedReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ReportsService,
    private readonly notifications: NotificationsService,
  ) {}

  /** The caller's own, the shared ones, or both; a report they can't run is left out (AC-31). */
  async list(scope: string | undefined, userId: string, ability: AppAbility) {
    if (scope && scope !== 'mine' && scope !== 'shared') {
      throw new BadRequestException('scope is mine or shared.');
    }
    const rows = await this.prisma.savedReport.findMany({
      where:
        scope === 'mine'
          ? { ownerUserId: userId }
          : scope === 'shared'
            ? { shared: true }
            : { OR: [{ ownerUserId: userId }, { shared: true }] },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    });
    return rows
      .filter((row) => this.runnable(row.reportKey, ability))
      .map((row) => this.summary(row, userId, ability));
  }

  /** 404 when private and not the caller's, or when they can't run its report. */
  async visible(
    id: string,
    userId: string,
    ability: AppAbility,
  ): Promise<{ row: SavedReport; def: ReportDefinition }> {
    const row = await this.prisma.savedReport.findUnique({ where: { id } });
    if (!row || (row.ownerUserId !== userId && !row.shared)) throw noSuch();
    const def = findReport(row.reportKey);
    if (!def || !canRunReport(def, ability)) throw noSuch();
    return { row, def };
  }

  async get(id: string, userId: string, ability: AppAbility) {
    const { row, def } = await this.visible(id, userId, ability);
    return this.view(row, def, userId, ability);
  }

  async create(
    dto: CreateSavedReportDto,
    user: AuthUser,
    ability: AppAbility,
    now = new Date(),
  ) {
    const def = this.reports.definition(dto.reportKey, ability);
    const data = {
      reportKey: def.key,
      name: dto.name,
      description: dto.description || null,
      filters: this.checkFilters(def, dto.filters, user.sub, ability, now),
      columns: this.checkColumns(def, dto.columns),
      sort: this.checkSort(def, dto.sort),
      shared: dto.shared ?? false,
    };
    const row = await this.insert(data, user, now);
    return this.view(row, def, user.sub, ability);
  }

  /** A private copy of one the caller can open (AC-29). */
  async copy(
    id: string,
    name: string | undefined,
    user: AuthUser,
    ability: AppAbility,
    now = new Date(),
  ) {
    const { row, def } = await this.visible(id, user.sub, ability);
    const wanted = name ?? `${row.name.slice(0, 73)} (copy)`;
    const data = {
      reportKey: row.reportKey,
      name: wanted,
      description: row.description,
      filters: row.filters as SavedFilters,
      columns: row.columns as string[],
      sort: row.sort as unknown as SavedSortDto,
      shared: false,
    };
    let created: SavedReport;
    try {
      created = await this.insert(data, user, now);
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      created = await this.insert(
        { ...data, name: `${wanted.slice(0, 76)} (2)` },
        user,
        now,
      );
    }
    return this.view(created, def, user.sub, ability);
  }

  async update(
    id: string,
    dto: UpdateSavedReportDto,
    user: AuthUser,
    ability: AppAbility,
    now = new Date(),
  ) {
    const { row, def } = await this.visible(id, user.sub, ability);
    this.mayChange(row, user.sub, ability);

    const next = {
      name: dto.name ?? row.name,
      description:
        dto.description === undefined
          ? row.description
          : dto.description || null,
      filters: dto.filters
        ? this.checkFilters(def, dto.filters, user.sub, ability, now)
        : (row.filters as SavedFilters),
      columns: dto.columns
        ? this.checkColumns(def, dto.columns)
        : (row.columns as string[]),
      sort: dto.sort
        ? this.checkSort(def, dto.sort)
        : (row.sort as unknown as SavedSortDto),
    };
    const shared = dto.shared ?? row.shared;

    const text = (value: unknown) =>
      value === null
        ? null
        : typeof value === 'string'
          ? value
          : JSON.stringify(value, sortedKeys);
    const changed = (Object.keys(next) as (keyof typeof next)[])
      .map((field) => ({
        field,
        before: text(row[field]),
        after: text(next[field]),
      }))
      .filter((c) => c.before !== c.after);
    const sharing = shared !== row.shared;
    if (changed.length === 0 && !sharing) {
      return this.view(row, def, user.sub, ability);
    }

    const saved = { id: row.id, name: next.name, reportKey: row.reportKey };
    const events: AuditEventData[] = [];
    if (changed.length > 0) {
      events.push(savedReportEvent('SAVED_REPORT_UPDATED', saved, changed));
    }
    if (sharing) {
      events.push(
        savedReportEvent(
          shared ? 'SAVED_REPORT_SHARED' : 'SAVED_REPORT_UNSHARED',
          saved,
        ),
      );
    }

    // The lock always moves forward, even for two saves in the same millisecond
    const updatedAt = new Date(
      Math.max(now.getTime(), row.updatedAt.getTime() + 1),
    );
    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.savedReport.updateMany({
          where: { id, updatedAt: new Date(dto.lastUpdatedAt) },
          data: {
            ...next,
            sort: { column: next.sort.column, dir: next.sort.dir },
            shared,
            ...(sharing ? { sharedAt: shared ? now : null } : {}),
            updatedByUserId: user.sub,
            updatedByName: whoName(user),
            updatedAt,
          },
        });
        if (count === 0) throw stale();
        await this.writeAudit(tx, user, events, now);
        // AC-38: unshared, so other people's subscriptions go
        if (sharing && !shared) {
          await dropSubscriptions(
            this.notifications,
            tx,
            saved,
            [row.ownerUserId, user.sub],
            'It is no longer shared.',
          );
        }
        return tx.savedReport.findUniqueOrThrow({ where: { id } });
      });
      return this.view(updated, def, user.sub, ability);
    } catch (error) {
      if (isUniqueViolation(error)) throw nameTaken();
      throw error;
    }
  }

  async remove(
    id: string,
    user: AuthUser,
    ability: AppAbility,
    now = new Date(),
  ): Promise<void> {
    const { row } = await this.visible(id, user.sub, ability);
    this.mayChange(row, user.sub, ability);
    await this.prisma.$transaction(async (tx) => {
      // AC-38: before the cascade takes them
      await dropSubscriptions(
        this.notifications,
        tx,
        row,
        [user.sub],
        'It was deleted.',
      );
      await tx.savedReport.delete({ where: { id } });
      await this.writeAudit(
        tx,
        user,
        [savedReportEvent('SAVED_REPORT_DELETED', row)],
        now,
      );
    });
  }

  private runnable(key: string, ability: AppAbility): boolean {
    const def = findReport(key);
    return !!def && canRunReport(def, ability);
  }

  private canEdit(row: SavedReport, userId: string, ability: AppAbility) {
    return (
      row.ownerUserId === userId ||
      (row.shared && holdsAll(ability, ['reports.manage']))
    );
  }

  private mayChange(row: SavedReport, userId: string, ability: AppAbility) {
    if (!this.canEdit(row, userId, ability)) {
      throw new ForbiddenException('You do not have permission to do that.');
    }
  }

  private summary(row: SavedReport, userId: string, ability: AppAbility) {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      reportKey: row.reportKey,
      reportTitle: findReport(row.reportKey)?.title ?? row.reportKey,
      ownerName: row.ownerName,
      mine: row.ownerUserId === userId,
      shared: row.shared,
      updatedAt: row.updatedAt.toISOString(),
      canEdit: this.canEdit(row, userId, ability),
    };
  }

  /**
   * AC-33 and AC-34: columns cut to the caller (counted in hiddenForRole), unknown columns and
   * filters left out and named in `ignored`, a sort that can't be shown falls back.
   */
  private view(
    row: SavedReport,
    def: ReportDefinition,
    userId: string,
    ability: AppAbility,
  ) {
    const allowed = new Set(allowedColumns(def, ability).map((c) => c.id));
    const known = new Set(def.columns.map((c) => c.id));
    const stored = row.columns as string[];
    const columns = stored.filter((c) => allowed.has(c));
    const filters: SavedFilters = {};
    const ignoredFilters: string[] = [];
    for (const [name, value] of Object.entries(row.filters as SavedFilters)) {
      if (supportsFilter(def, name)) filters[name] = value;
      else ignoredFilters.push(name);
    }
    const sort = row.sort as unknown as SavedSortDto;
    return {
      ...this.summary(row, userId, ability),
      filters,
      columns,
      sort: allowed.has(sort.column)
        ? sort
        : { column: def.defaultSort.key, dir: def.defaultSort.dir },
      hiddenForRole: stored.filter((c) => known.has(c) && !allowed.has(c))
        .length,
      ignored: {
        columns: stored.filter((c) => !known.has(c)),
        filters: ignoredFilters,
      },
    };
  }

  /** Only this report's filters, with values its preview accepts. */
  private checkFilters(
    def: ReportDefinition,
    filters: Record<string, unknown>,
    userId: string,
    ability: AppAbility,
    now: Date,
  ): SavedFilters {
    const out: SavedFilters = {};
    for (const [name, value] of Object.entries(filters)) {
      if (value === '' || value == null) continue;
      if (typeof value !== 'string' || value.length > 2000) {
        throw badFilter(`${name} must be text.`);
      }
      if (!supportsFilter(def, name)) {
        throw badFilter(`${def.title} has no ${name} filter.`);
      }
      out[name] = value;
    }
    // The preview's own value checks (400 BAD_FILTER or BAD_PERIOD)
    buildContext(def, out, ability, userId, now, 0);
    // A preset stays relative; fixed dates are kept only for Custom
    if (out.period && out.period !== 'custom') {
      delete out.from;
      delete out.to;
    }
    return out;
  }

  private checkColumns(def: ReportDefinition, columns: string[]): string[] {
    const unique = [...new Set(columns)];
    const known = new Set(def.columns.map((c) => c.id));
    const unknown = unique.filter((c) => !known.has(c));
    if (unknown.length > 0) {
      throw badFilter(`Unknown columns: ${unknown.join(', ')}.`);
    }
    return unique;
  }

  private checkSort(def: ReportDefinition, sort: SavedSortDto) {
    if (!Object.hasOwn(def.sorts, sort.column)) {
      throw badFilter(`${def.title} can't be sorted by ${sort.column}.`);
    }
    return { column: sort.column, dir: sort.dir };
  }

  /** One new row and its audit row, under the per owner limit (AC-27). */
  private async insert(
    data: {
      reportKey: string;
      name: string;
      description: string | null;
      filters: SavedFilters;
      columns: string[];
      sort: SavedSortDto;
      shared: boolean;
    },
    user: AuthUser,
    now: Date,
  ): Promise<SavedReport> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Two saves at once must not both pass the count
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`saved-reports:${user.sub}`}))`;
        const owned = await tx.savedReport.count({
          where: { ownerUserId: user.sub },
        });
        if (owned >= SAVED_REPORT_LIMIT) {
          throw new UnprocessableEntityException({
            statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
            code: 'SAVED_REPORT_LIMIT',
            message: `You can keep up to ${SAVED_REPORT_LIMIT} saved reports. Delete one first.`,
          });
        }
        const row = await tx.savedReport.create({
          data: {
            ...data,
            sort: { column: data.sort.column, dir: data.sort.dir },
            sharedAt: data.shared ? now : null,
            ownerUserId: user.sub,
            ownerName: whoName(user),
            updatedByUserId: user.sub,
            updatedByName: whoName(user),
            createdAt: now,
            updatedAt: now,
          },
        });
        await this.writeAudit(
          tx,
          user,
          [
            savedReportEvent('SAVED_REPORT_CREATED', row, [
              { field: 'shared', before: null, after: String(row.shared) },
            ]),
          ],
          now,
        );
        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw nameTaken();
      throw error;
    }
  }

  private async writeAudit(
    tx: Prisma.TransactionClient,
    user: AuthUser,
    events: AuditEventData[],
    now: Date,
  ) {
    for (const [i, event] of events.entries()) {
      await tx.auditLog.create({
        data: auditData(user, event, stampedAt(now, i)),
      });
    }
  }
}

function badFilter(message: string) {
  return new BadRequestException({ code: 'BAD_FILTER', message });
}

/** `period` brings from and to with it; every other name is the definition's own. */
function supportsFilter(def: ReportDefinition, name: string): boolean {
  const filter = name === 'from' || name === 'to' ? 'period' : name;
  return (def.filters as string[]).includes(filter);
}
