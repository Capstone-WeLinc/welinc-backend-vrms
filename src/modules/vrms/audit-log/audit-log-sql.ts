import { Prisma } from '@prisma/client';
import {
  abilityUserId,
  canViewCosts,
  garagesOf,
  type AppAbility,
} from '../../../auth/permissions/ability.factory';
import { DOCUMENT_KINDS } from '../../attachments/attachment-kinds';
import { MAKE_MODEL } from '../../reports/report-definitions/ticket-sql';
import { scopeSql } from '../../reports/report-context';
import {
  AUDIT_ACTIONS,
  AUDIT_CATEGORIES,
  AUDIT_CATEGORY,
  WORTH_CHECKING,
  type AuditCursor,
} from '../audit-events';
import { pickedGarages } from '../ticket-access';
import type { AuditFiltersDto } from './audit-log.dto';
import { FIELD_GROUPS, RUN_PHOTO_KINDS, RUN_STEP_ACTIONS } from './audit-words';

// Spec 0045: the filter, hidden row and run SQL of every audit log read. Tagged Prisma.sql only,
// every value bound; Prisma.raw only ever takes the constant table aliases below.

const AND = (parts: Prisma.Sql[]) =>
  parts.length > 0 ? Prisma.join(parts, ' AND ') : Prisma.sql`TRUE`;
const OR = (parts: Prisma.Sql[]) =>
  parts.length > 0
    ? Prisma.sql`(${Prisma.join(parts, ' OR ')})`
    : Prisma.sql`FALSE`;

const col = (alias: string, name: string) => Prisma.raw(`${alias}.${name}`);

/** `changes` holds an element with these properties. */
const hasChange = (alias: string, element: Record<string, string>) =>
  Prisma.sql`${col(alias, 'changes')} @> ${JSON.stringify([element])}::jsonb`;

/** The rows of audit_logs `a` with their ticket `t`, truck `v` and garage `g`. */
export const AUDIT_FROM = Prisma.sql`audit_logs a
  LEFT JOIN repair_tickets t ON t.id = a.repair_ticket_id
  LEFT JOIN vehicles v ON v.id = t.vehicle_id
  LEFT JOIN garages g ON g.id = t.garage_id`;

export const AUDIT_COLUMNS = Prisma.sql`a.id, a.action, a.created_at AS "createdAt",
  a.actor_user_id AS "actorUserId", a.actor_name AS "actorName",
  a.actor_email AS "actorEmail", a.actor_role AS "actorRole", a.changes, a.note,
  t.id AS "ticketId", t.repair_number AS "repairNumber",
  v.id AS "vehicleId", v.plate_number AS "plate", ${MAKE_MODEL} AS "model",
  g.id AS "garageId", g.name AS "garageName"`;

export type AuditDbRow = {
  id: string;
  action: string;
  createdAt: Date;
  actorUserId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  actorRole: string | null;
  changes: Prisma.JsonValue;
  note: string | null;
  ticketId: string | null;
  repairNumber: string | null;
  vehicleId: string | null;
  plate: string | null;
  model: string | null;
  garageId: string | null;
  garageName: string | null;
};

// ── Hidden rows and the caller's scope ──────────────────────────────────────

/** The SQL twin of `hiddenAuditEvents` (spec 0045, AC-16). */
export function hiddenSql(viewCosts: boolean, alias = 'a'): Prisma.Sql {
  if (viewCosts) return Prisma.sql`TRUE`;
  const documents = OR(
    DOCUMENT_KINDS.map((kind) =>
      hasChange(alias, { field: 'kind', after: kind }),
    ),
  );
  return Prisma.sql`(${col(alias, 'action')} <> 'COST_UPDATE'
    AND NOT (${col(alias, 'action')} IN ('ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED') AND ${documents}))`;
}

/**
 * Spec 0045, AC-28 (spec 0046): a caller without every garage reads only rows on tickets they may
 * read, never a row about no ticket. Needs the `t` join.
 */
export function scopeRowsSql(ability: AppAbility): Prisma.Sql {
  if (garagesOf(ability) === null) return Prisma.sql`TRUE`;
  return Prisma.sql`(a.repair_ticket_id IS NOT NULL
    AND ${scopeSql(ability, abilityUserId(ability) ?? '')})`;
}

/** Hidden rows and scope: every read in this folder adds it. */
export function visibleSql(ability: AppAbility): Prisma.Sql {
  return Prisma.sql`${hiddenSql(canViewCosts(ability))} AND ${scopeRowsSql(ability)}`;
}

/**
 * Spec 0045, AC-27: a "Garages changed" row that added or removed this garage, by its id, or by
 * the garage's current name on a row written before the ids were stored.
 */
function personGarageMoved(garageId: string): Prisma.Sql {
  const holds = (side: 'before' | 'after', value: Prisma.Sql, split: string) =>
    Prisma.sql`${value} = ANY(coalesce(string_to_array(c->>${side}, ${split}), '{}'))`;
  const changed = (value: Prisma.Sql, split: string) =>
    Prisma.sql`(${holds('before', value, split)}) <> (${holds('after', value, split)})`;
  return Prisma.sql`(a.repair_ticket_id IS NULL AND a.action = 'PERSON_GARAGES_CHANGED' AND (
    EXISTS (SELECT 1 FROM jsonb_array_elements(a.changes) c
      WHERE c->>'field' = 'personGarageIds'
        AND ${changed(Prisma.sql`${garageId}::text`, ',')})
    OR (NOT ${hasChange('a', { field: 'personGarageIds' })} AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(a.changes) c, garages pg
      WHERE pg.id = ${garageId}::uuid AND c->>'field' = 'personGarages'
        AND ${changed(Prisma.sql`pg.name`, ', ')}))))`;
}

/** The top bar's garage pick (spec 0045, AC-26, AC-27). A garage outside the caller's finds nothing. */
export function garageSql(
  ability: AppAbility,
  picked: string | undefined,
): Prisma.Sql {
  if (!picked) return Prisma.sql`TRUE`;
  const id = picked.toLowerCase();
  const allowed = pickedGarages(ability, picked) ?? [];
  if (allowed.length === 0) return Prisma.sql`FALSE`;
  return Prisma.sql`(t.garage_id = ${id}::uuid OR ${personGarageMoved(id)})`;
}

// ── Filters ─────────────────────────────────────────────────────────────────

const like = (value: string) => `%${value.replace(/[\\%_]/g, '\\$&')}%`;

/** `change`: categories, WORTH_CHECKING and actions as one list of actions. */
export function expandChange(values: readonly string[]): string[] {
  const actions = new Set<string>();
  for (const value of values) {
    if (value === 'WORTH_CHECKING') {
      WORTH_CHECKING.forEach((a) => actions.add(a));
    } else if ((AUDIT_CATEGORIES as readonly string[]).includes(value)) {
      AUDIT_ACTIONS.filter((a) => AUDIT_CATEGORY[a] === value).forEach((a) =>
        actions.add(a),
      );
    } else {
      actions.add(value);
    }
  }
  return [...actions];
}

function peopleSql(values: readonly string[]): Prisma.Sql {
  const sources = values.filter((v) => /^(SYSTEM|VMMS|BMS)$/i.test(v));
  const ids = values.filter((v) => !sources.includes(v));
  const parts: Prisma.Sql[] = [];
  if (ids.length > 0) {
    parts.push(
      Prisma.sql`a.actor_user_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})`,
    );
  }
  if (sources.length > 0) {
    parts.push(Prisma.sql`(a.actor_user_id IS NULL AND a.actor_email IS NULL
      AND CASE WHEN a.actor_name IN ('VMMS', 'BMS') THEN a.actor_name ELSE 'SYSTEM' END
        = ANY(${sources.map((s) => s.toUpperCase())}::text[]))`);
  }
  return OR(parts);
}

function fieldSql(key: string, viewCosts: boolean): Prisma.Sql {
  if (!Object.hasOwn(FIELD_GROUPS, key) || (key === 'cost' && !viewCosts)) {
    return Prisma.sql`FALSE`;
  }
  const { names, only } = FIELD_GROUPS[key];
  const holds = OR(names.map((field) => hasChange('a', { field })));
  return only
    ? Prisma.sql`(a.action = ANY(${only}::text[]) AND ${holds})`
    : holds;
}

/** Every filter of the address, over the rows of `AUDIT_FROM`. `from` and `to` are resolved. */
export function filterSql(
  ability: AppAbility,
  filters: AuditFiltersDto,
  period: { from: Date; to: Date },
): Prisma.Sql {
  const parts: Prisma.Sql[] = [
    Prisma.sql`a.created_at >= ${period.from}`,
    Prisma.sql`a.created_at < ${period.to}`,
  ];
  const q = filters.q?.trim() ?? '';
  if (q.length >= 2) {
    const pattern = like(q);
    const noSpace = like(q.replace(/ /g, ''));
    parts.push(
      OR([
        Prisma.sql`v.plate_number ILIKE ${pattern}`,
        Prisma.sql`replace(v.plate_number, ' ', '') ILIKE ${noSpace}`,
        Prisma.sql`(v.id IS NOT NULL AND ${MAKE_MODEL} ILIKE ${pattern})`,
        Prisma.sql`t.repair_number ILIKE ${pattern}`,
        Prisma.sql`a.note ILIKE ${pattern}`,
      ]),
    );
  }
  if (filters.people?.length) parts.push(peopleSql(filters.people));
  if (filters.change?.length) {
    parts.push(
      Prisma.sql`a.action = ANY(${expandChange(filters.change)}::text[])`,
    );
  }
  if (filters.role) parts.push(Prisma.sql`a.actor_role = ${filters.role}`);
  parts.push(garageSql(ability, filters.garageId));
  if (filters.vehicleId) {
    parts.push(Prisma.sql`t.vehicle_id = ${filters.vehicleId}::uuid`);
  }
  const ticket = filters.ticket?.trim() ?? '';
  if (ticket.length >= 2) {
    parts.push(Prisma.sql`t.repair_number ILIKE ${like(ticket)}`);
  }
  if (filters.field) {
    parts.push(fieldSql(filters.field, canViewCosts(ability)));
  }
  if (filters.reason) {
    const empty = Prisma.sql`btrim(coalesce(a.note, '')) = ''`;
    parts.push(filters.reason === 'no' ? empty : Prisma.sql`NOT (${empty})`);
  }
  return AND(parts);
}

export function beforeCursorSql(cursor: AuditCursor): Prisma.Sql {
  return Prisma.sql`(a.created_at, a.id) < (${cursor.createdAt}, ${cursor.id}::uuid)`;
}

// ── Runs (spec 0045, Run rule) ──────────────────────────────────────────────

export function busySql(alias: string): Prisma.Sql {
  const photo = OR(
    RUN_PHOTO_KINDS.map((kind) =>
      hasChange(alias, { field: 'kind', after: kind }),
    ),
  );
  return Prisma.sql`(${col(alias, 'action')} = ANY(${RUN_STEP_ACTIONS}::text[])
    OR (${col(alias, 'action')} = 'ATTACHMENT_ADDED' AND ${photo}))`;
}

const photoKind = (alias: string) =>
  Prisma.sql`(SELECT c->>'after' FROM jsonb_array_elements(${col(alias, 'changes')}) c
    WHERE c->>'field' = 'kind' LIMIT 1)`;

const manilaDay = (alias: string) =>
  Prisma.sql`(${col(alias, 'created_at')} AT TIME ZONE 'Asia/Manila')::date`;

/** Two busy rows are the same: ticket, action, photo kind, person, role, reason and Manila day. */
export function sameSql(n: string, a: string): Prisma.Sql {
  return Prisma.sql`(${col(n, 'repair_ticket_id')} = ${col(a, 'repair_ticket_id')}
    AND ${col(n, 'action')} = ${col(a, 'action')}
    AND ${photoKind(n)} IS NOT DISTINCT FROM ${photoKind(a)}
    AND ${col(n, 'actor_user_id')} IS NOT DISTINCT FROM ${col(a, 'actor_user_id')}
    AND ${col(n, 'actor_role')} IS NOT DISTINCT FROM ${col(a, 'actor_role')}
    AND (${col(a, 'actor_user_id')} IS NOT NULL
      OR ${col(n, 'actor_name')} IS NOT DISTINCT FROM ${col(a, 'actor_name')})
    AND ${col(n, 'note')} IS NOT DISTINCT FROM ${col(a, 'note')}
    AND ${manilaDay(n)} = ${manilaDay(a)})`;
}

const after = (x: string, y: string) =>
  Prisma.sql`(${col(x, 'created_at')}, ${col(x, 'id')}) > (${col(y, 'created_at')}, ${col(y, 'id')})`;

/** No row that isn't busy sits on the ticket between rows `from` and `to`. */
function unbroken(ticket: string, from: string, to: string): Prisma.Sql {
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM audit_logs b
    WHERE b.repair_ticket_id = ${col(ticket, 'repair_ticket_id')}
      AND ${after('b', from)}
      AND ${after(to, 'b')}
      AND NOT ${busySql('b')})`;
}

/** Row `a` is the newest of its run (or not part of one): the only row a list shows. */
export function runHeadSql(): Prisma.Sql {
  return Prisma.sql`(a.repair_ticket_id IS NULL OR NOT ${busySql('a')} OR NOT EXISTS (
    SELECT 1 FROM audit_logs n
    WHERE n.repair_ticket_id = a.repair_ticket_id
      AND ${after('n', 'a')}
      AND ${sameSql('n', 'a')}
      AND ${unbroken('a', 'a', 'n')}))`;
}

/** The rows of the runs headed by `ids`, newest first, as (head, id). */
export function runRowsSql(ids: readonly string[]): Prisma.Sql {
  return Prisma.sql`SELECT a.id AS "head", m.id, m.action, m.changes, m.created_at AS "createdAt"
    FROM audit_logs a
    JOIN audit_logs m ON ${sameSql('m', 'a')}
      AND (m.created_at, m.id) <= (a.created_at, a.id)
      AND ${unbroken('a', 'm', 'a')}
    WHERE a.id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
      AND ${busySql('a')}
    ORDER BY m.created_at DESC, m.id DESC`;
}

/** The newest row of the run that row `id` sits in; no row when it isn't in a run. */
export function headOfSql(id: string): Prisma.Sql {
  return Prisma.sql`SELECT h.id FROM audit_logs a
    JOIN audit_logs h ON ${sameSql('h', 'a')}
      AND (h.created_at, h.id) >= (a.created_at, a.id)
      AND ${unbroken('a', 'a', 'h')}
    WHERE a.id = ${id}::uuid AND ${busySql('a')}
    ORDER BY h.created_at DESC, h.id DESC
    LIMIT 1`;
}
