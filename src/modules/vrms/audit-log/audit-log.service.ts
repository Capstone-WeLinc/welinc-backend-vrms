import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  abilityUserId,
  canViewCosts,
  garagesOf,
  type AppAbility,
} from '../../../auth/permissions/ability.factory';
import { PrismaService } from '../../../shared/prisma.service';
import { resolvePeriod } from '../../reports/period';
import { scopeSql } from '../../reports/report-context';
import { MAKE_MODEL } from '../../reports/report-definitions/ticket-sql';
import {
  type AuditChange,
  decodeCursor,
  encodeCursor,
  readChanges,
  WORTH_CHECKING,
  systemLabel,
} from '../audit-events';
import { pickedGarages } from '../ticket-access';
import type { AuditListQueryDto } from './audit-log.dto';
import {
  AUDIT_COLUMNS,
  AUDIT_FROM,
  beforeCursorSql,
  filterSql,
  garageSql,
  headOfSql,
  runHeadSql,
  runRowsSql,
  visibleSql,
  type AuditDbRow,
} from './audit-log-sql';
import type {
  AuditActorItem,
  AuditChoices,
  AuditLogDetail,
  AuditLogPage,
  AuditLogRow,
} from './audit-log.types';
import {
  aboutOf,
  changeChoices,
  fieldChoices,
  fieldLines,
  isBusy,
  itemText,
  rowTitle,
  summaryOf,
} from './audit-words';

export const AUDIT_LOG_PAGE_SIZE = 50;
/** On this ticket: at most this many rows, the open one included, up to 2 of them newer. */
const NEARBY = 5;

export function notAvailable() {
  return new NotFoundException({
    statusCode: 404,
    code: 'AUDIT_EVENT_NOT_FOUND',
    message: 'This change isn\u2019t available.',
  });
}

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
      name: source === 'SYSTEM' ? 'System' : systemLabel(source),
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

  /** Spec 0045: one row for the panel. A row inside a run answers as the run. */
  async detail(id: string, ability: AppAbility): Promise<AuditLogDetail> {
    const [head] = await this.prisma.$queryRaw<{ id: string }[]>(headOfSql(id));
    const headId = head?.id ?? id;
    const [row] = await this.prisma.$queryRaw<AuditDbRow[]>`
      SELECT ${AUDIT_COLUMNS} FROM ${AUDIT_FROM}
      WHERE a.id = ${headId}::uuid AND ${visibleSql(ability)}`;
    if (!row) throw notAvailable();

    const changes = readChanges(row.changes);
    const run = (await this.runs([row.id])).get(row.id) ?? [];
    return {
      ...toRow(row, run.length || 1, changes),
      fields: isBusy(row.action, changes)
        ? []
        : fieldLines(row.action, changes),
      items: [...run].reverse().map((item) => ({
        id: item.id,
        at: item.createdAt.toISOString(),
        text: itemText(item.action, readChanges(item.changes)),
      })),
      nearby: await this.nearby(row, ability),
      about: aboutOf(row.action, changes),
      movedFrom: await this.movedFrom(row.ticketId),
    };
  }

  private async nearby(
    row: AuditDbRow,
    ability: AppAbility,
  ): Promise<AuditLogDetail['nearby']> {
    if (!row.ticketId) return [];
    const where = Prisma.sql`a.repair_ticket_id = ${row.ticketId}::uuid
      AND ${visibleSql(ability)} AND ${runHeadSql()}`;
    const newer = await this.prisma.$queryRaw<AuditDbRow[]>`
      SELECT ${AUDIT_COLUMNS} FROM ${AUDIT_FROM}
      WHERE ${where} AND (a.created_at, a.id) > (${row.createdAt}, ${row.id}::uuid)
      ORDER BY a.created_at ASC, a.id ASC LIMIT ${NEARBY - 1}`;
    const older = await this.prisma.$queryRaw<AuditDbRow[]>`
      SELECT ${AUDIT_COLUMNS} FROM ${AUDIT_FROM}
      WHERE ${where} AND ${beforeCursorSql(row)}
      ORDER BY a.created_at DESC, a.id DESC LIMIT ${NEARBY - 1}`;
    // Up to 2 newer, then older; near an end the other side fills in
    const olderCount = Math.min(
      older.length,
      NEARBY - 1 - Math.min(newer.length, 2),
    );
    const newerCount = Math.min(newer.length, NEARBY - 1 - olderCount);
    if (olderCount + newerCount === 0) return [];
    const shown = [
      ...newer.slice(0, newerCount).reverse(),
      row,
      ...older.slice(0, olderCount),
    ];
    const runs = await this.runs(shown.map((r) => r.id));
    return shown.map((r) => ({
      id: r.id,
      at: r.createdAt.toISOString(),
      summary: summaryOf(
        r.action,
        readChanges(r.changes),
        runs.get(r.id)?.length ?? 1,
      ),
    }));
  }

  /** AC-29: the ticket's newest move, whatever the filters. */
  private async movedFrom(
    ticketId: string | null,
  ): Promise<AuditLogDetail['movedFrom']> {
    if (!ticketId) return null;
    const moves = await this.prisma.auditLog.findMany({
      where: { repairTicketId: ticketId, action: 'GARAGE_CHANGE' },
      select: { changes: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    for (const move of moves) {
      const garage = readChanges(move.changes).find(
        (c) => c.field === 'garage',
      )?.before;
      if (garage) return { garage, at: move.createdAt.toISOString() };
    }
    return null;
  }

  /** Spec 0045: the lists the filter menus offer, under the picked garage. */
  async choices(
    garageId: string | undefined,
    ability: AppAbility,
  ): Promise<AuditChoices> {
    const rows = Prisma.sql`${visibleSql(ability)} AND ${garageSql(ability, garageId)}`;
    const people = await this.prisma.$queryRaw<
      { id: string; name: string; role: string | null }[]
    >`
      SELECT DISTINCT ON (a.actor_user_id) a.actor_user_id AS id,
        coalesce(a.actor_name, a.actor_email, '') AS name, a.actor_role AS role
      FROM ${AUDIT_FROM}
      WHERE a.actor_user_id IS NOT NULL AND ${rows}
      ORDER BY a.actor_user_id, a.created_at DESC, a.id DESC`;
    const roles = await this.prisma.$queryRaw<{ role: string }[]>`
      SELECT DISTINCT a.actor_role AS role FROM ${AUDIT_FROM}
      WHERE a.actor_role IS NOT NULL AND a.actor_role <> 'SYSTEM' AND ${rows}
      ORDER BY 1`;

    const picked = pickedGarages(ability, garageId);
    const inPicked =
      picked === null
        ? Prisma.sql`TRUE`
        : picked.length === 0
          ? Prisma.sql`FALSE`
          : Prisma.sql`t.garage_id IN (${Prisma.join(picked.map((id) => Prisma.sql`${id}::uuid`))})`;
    const readable =
      garagesOf(ability) === null
        ? Prisma.sql`TRUE`
        : scopeSql(ability, abilityUserId(ability) ?? '');
    const trucks = await this.prisma.$queryRaw<AuditChoices['trucks']>`
      SELECT v.id, v.plate_number AS plate, ${MAKE_MODEL} AS model
      FROM vehicles v
      WHERE EXISTS (SELECT 1 FROM repair_tickets t
        WHERE t.vehicle_id = v.id AND ${inPicked} AND ${readable})
      ORDER BY v.plate_number`;

    const viewCosts = canViewCosts(ability);
    return {
      people: people
        .filter((p) => p.name !== 'Deleted user')
        .sort((a, b) => a.name.localeCompare(b.name)),
      roles: roles.map((r) => r.role),
      trucks,
      changes: changeChoices(viewCosts),
      worthChecking: [...WORTH_CHECKING],
      fields: fieldChoices(viewCosts),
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
