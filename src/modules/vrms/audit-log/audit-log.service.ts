import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { PrismaService } from '../../../shared/prisma.service';
import { resolvePeriod } from '../../reports/period';
import {
  type AuditChange,
  decodeCursor,
  encodeCursor,
  readChanges,
} from '../audit-events';
import type { AuditListQueryDto } from './audit-log.dto';
import {
  AUDIT_COLUMNS,
  AUDIT_FROM,
  beforeCursorSql,
  filterSql,
  runHeadSql,
  runRowsSql,
  visibleSql,
  type AuditDbRow,
} from './audit-log-sql';
import type {
  AuditActorItem,
  AuditLogPage,
  AuditLogRow,
} from './audit-log.types';
import { rowTitle, summaryOf } from './audit-words';

export const AUDIT_LOG_PAGE_SIZE = 50;

export type RunRow = {
  head: string;
  id: string;
  action: string;
  changes: Prisma.JsonValue;
  createdAt: Date;
};

export function actorOf(row: AuditDbRow): AuditActorItem {
  if (row.actorUserId === null && row.actorEmail === null) {
    const source =
      row.actorName === 'VMMS' || row.actorName === 'BMS'
        ? row.actorName
        : 'SYSTEM';
    return {
      source,
      id: null,
      name: source === 'SYSTEM' ? 'System' : source,
      email: null,
      role: null,
    };
  }
  return {
    source: 'PERSON',
    id: row.actorUserId,
    name: row.actorName ?? row.actorEmail ?? '',
    email: row.actorEmail,
    role: row.actorRole,
  };
}

export function toRow(
  row: AuditDbRow,
  count: number,
  changes: AuditChange[] = readChanges(row.changes),
): AuditLogRow {
  return {
    id: row.id,
    type: row.action,
    at: row.createdAt.toISOString(),
    title: rowTitle(row.action, changes, count),
    actor: actorOf(row),
    summary: summaryOf(row.action, changes, count),
    count,
    ticket:
      row.ticketId && row.repairNumber
        ? { id: row.ticketId, repairNumber: row.repairNumber }
        : null,
    truck:
      row.vehicleId && row.plate
        ? { id: row.vehicleId, plate: row.plate, model: row.model ?? '' }
        : null,
    garage:
      row.garageId && row.garageName
        ? { id: row.garageId, name: row.garageName }
        : null,
    note: row.note,
  };
}

@Injectable()
export class AuditLogService {
  constructor(private readonly prisma: PrismaService) {}

  /** Spec 0045: one page of rows, newest first, with runs folded into their newest row. */
  async list(
    query: AuditListQueryDto,
    ability: AppAbility,
    now = new Date(),
  ): Promise<AuditLogPage> {
    const limit = query.limit ?? AUDIT_LOG_PAGE_SIZE;
    const period = resolvePeriod('custom', query.from, query.to, now);
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    const where = Prisma.sql`${visibleSql(ability)} AND ${filterSql(ability, query, period)} AND ${runHeadSql()}`;

    const rows = await this.prisma.$queryRaw<AuditDbRow[]>`
      SELECT ${AUDIT_COLUMNS} FROM ${AUDIT_FROM}
      WHERE ${where} AND ${cursor ? beforeCursorSql(cursor) : Prisma.sql`TRUE`}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT ${limit + 1}`;
    const page = rows.slice(0, limit);
    const runs = await this.runs(page.map((r) => r.id));
    const total = cursor ? null : await this.count(where);

    return {
      data: page.map((row) => toRow(row, runs.get(row.id)?.length ?? 1)),
      nextCursor:
        rows.length > limit ? encodeCursor(page[page.length - 1]) : null,
      total,
    };
  }

  private async count(where: Prisma.Sql): Promise<number> {
    const [{ n }] = await this.prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ${AUDIT_FROM} WHERE ${where}`;
    return n;
  }

  /** Each head's run rows, newest first. A head that isn't busy has no entry. */
  async runs(ids: string[]): Promise<Map<string, RunRow[]>> {
    const runs = new Map<string, RunRow[]>();
    if (ids.length === 0) return runs;
    const rows = await this.prisma.$queryRaw<RunRow[]>(runRowsSql(ids));
    for (const row of rows) {
      const run = runs.get(row.head);
      if (run) run.push(row);
      else runs.set(row.head, [row]);
    }
    return runs;
  }
}
