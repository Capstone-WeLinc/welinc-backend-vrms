import { BadRequestException } from '@nestjs/common';
import { Prisma, RepairPriority, RepairStatus } from '@prisma/client';
import type { PermissionKey } from '../../auth/permissions/catalog';
import {
  canViewCosts,
  garagesOf,
  type AppAbility,
} from '../../auth/permissions/ability.factory';
import { readableTickets } from '../vrms/ticket-access';
import { OPEN_STATUSES } from '../vrms/ticket-statuses';
import { PERIOD_PRESETS, resolvePeriod, type PeriodPreset } from './period';
import type {
  ColumnDef,
  FilterName,
  ReportContext,
  ReportDefinition,
  ReportFilters,
  SummaryDef,
} from './report-types';

// Spec 0041, Feature design: report-context builds `ctx` from a request (or a subscription):
// the period in Asia/Manila, the filters, the visible columns (requested ∩ allowed, in requested
// order), the sort, the paging, the row scope and what was ignored. Rights are applied here, on
// the server only (AC-31 to AC-34).

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;
export const MAX_OFFSET_ROWS = 100_000;
export const MAX_COLUMNS = 40;

export type ReportQuery = Record<string, string | undefined>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCING = ['in_house', 'outsourced'];
const HOLD_DECISIONS = ['PENDING', 'CONFIRMED', 'REJECTED'];

/** Every filter name a request may carry; one the report doesn't support is ignored (AC-34). */
const FILTER_NAMES: FilterName[] = [
  'garageId',
  'status',
  'priority',
  'vehicleId',
  'mechanicId',
  'categoryId',
  'model',
  'sourcing',
  'shopId',
  'reasonId',
  'verifiedBy',
  'dueResult',
  'decision',
  'repeatRepair',
  'fixedFirstTime',
];
const PERIOD_PARAMS = ['period', 'from', 'to'];

/**
 * AC-45: the request as a query string that runs the same export again: what was asked for
 * (a preset period stays relative) plus the columns shown. Paging and format are not part of it.
 */
export function rerunQuery(query: ReportQuery, ctx: ReportContext): string {
  const names = [
    ...PERIOD_PARAMS,
    ...FILTER_NAMES,
    'dateBy',
    'group',
    'sort',
    'dir',
  ];
  const params = new URLSearchParams();
  for (const name of names) {
    const value = query[name];
    if (value) params.set(name, value);
  }
  params.set('cols', ctx.columns.map((c) => c.id).join(','));
  return params.toString();
}

function badRequest(message: string): never {
  throw new BadRequestException({ code: 'BAD_FILTER', message });
}

function csv(value: string | undefined): string[] {
  if (!value) return [];
  return [
    ...new Set(
      value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
}

function checkValues(
  def: ReportDefinition,
  name: FilterName,
  values: string[],
): string[] {
  switch (name) {
    case 'status':
      if (values.some((v) => !(v in RepairStatus))) {
        badRequest('status holds an unknown value.');
      }
      return values;
    case 'priority':
      if (values.some((v) => !(v in RepairPriority))) {
        badRequest('priority holds an unknown value.');
      }
      return values;
    case 'sourcing':
      if (values.some((v) => !SOURCING.includes(v))) {
        badRequest('sourcing is in_house or outsourced.');
      }
      return values;
    case 'garageId':
    case 'vehicleId':
    case 'mechanicId':
    case 'categoryId':
    case 'shopId':
    case 'reasonId':
    case 'verifiedBy':
      if (values.some((v) => !UUID.test(v))) {
        badRequest(`${name} holds a value that is not an id.`);
      }
      return values;
    case 'dueResult':
      if (values.some((v) => !def.dueResults?.includes(v))) {
        badRequest('dueResult holds an unknown value.');
      }
      return values;
    // Spec 0049, AC-24
    case 'decision':
      if (values.some((v) => !HOLD_DECISIONS.includes(v))) {
        badRequest('decision is PENDING, CONFIRMED or REJECTED.');
      }
      return values;
    case 'repeatRepair':
    case 'fixedFirstTime':
      if (values.some((v) => v !== 'yes' && v !== 'no')) {
        badRequest(`${name} is yes or no.`);
      }
      return values;
    default:
      return values;
  }
}

/** A single valued option the report offers (dateBy, group); ignored elsewhere (AC-34). */
function option<T extends string>(
  def: ReportDefinition,
  name: 'dateBy' | 'group',
  value: string | undefined,
  allowed: readonly [T, ...T[]],
  ignored: string[],
): T {
  if (!value) return allowed[0];
  if (!def.filters.includes(name)) {
    ignored.push(name);
    return allowed[0];
  }
  if (!(allowed as readonly string[]).includes(value)) {
    badRequest(`${name} is one of ${allowed.join(', ')}.`);
  }
  return value as T;
}

function intParam(
  value: string | undefined,
  name: string,
  fallback: number,
): number {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value)) badRequest(`${name} must be a whole number.`);
  return Number(value);
}

/** Whether the caller holds every key (a column's or a report's requirement). */
export function holdsAll(
  ability: AppAbility,
  keys: PermissionKey[] | undefined,
): boolean {
  return (keys ?? []).every((k) => ability.can(k, 'Permission'));
}

/** Columns the caller may see: costs are dropped without the keys (AC-33). */
export function allowedColumns(
  def: ReportDefinition,
  ability: AppAbility,
): ColumnDef[] {
  return def.columns.filter((c) => holdsAll(ability, c.requires));
}

export function allowedSummary(
  def: ReportDefinition,
  ability: AppAbility,
): SummaryDef[] {
  return def.summary.filter((s) => holdsAll(ability, s.requires));
}

/** AC-31: the report needs reports.view plus its own extra keys. */
export function canRunReport(
  def: ReportDefinition,
  ability: AppAbility,
): boolean {
  return holdsAll(ability, ['reports.view', ...def.extraKeys]);
}

/**
 * AC-32: the SQL form of readableTickets(ability), over `t` = repair_tickets. All tickets with
 * ticket.view_all, none when the caller reads none, else the tickets they are assigned to.
 * Spec 0046, AC-21: a limited holder gets the tickets of their garages too, plus their own.
 */
export function scopeSql(ability: AppAbility, userId: string): Prisma.Sql {
  if (readableTickets(ability) === null) return Prisma.sql`FALSE`;
  const garages = garagesOf(ability);
  if (garages === null && ability.can('ticket.view_all', 'Permission')) {
    return Prisma.sql`TRUE`;
  }
  const assigned = Prisma.sql`t.id IN (
    SELECT ta.repair_ticket_id FROM ticket_assignments ta
    JOIN mechanics m ON m.id = ta.mechanic_id
    WHERE m.auth_user_id = ${userId}::uuid)`;
  if (garages === null) return assigned;
  const inGarages =
    garages.length === 0
      ? Prisma.sql`FALSE`
      : Prisma.sql`t.garage_id IN (${Prisma.join(
          garages.map((id) => Prisma.sql`${id}::uuid`),
        )})`;
  return Prisma.sql`(${inGarages} OR ${assigned})`;
}

export function buildContext(
  def: ReportDefinition,
  query: ReportQuery,
  ability: AppAbility,
  userId: string,
  now: Date,
  dueSoonHours: number,
  usualTime: ReportContext['usualTime'] = { minSamples: 3, gapPercent: 25 },
): ReportContext {
  const ignored = { columns: [] as string[], filters: [] as string[] };

  // Period (AC-14): snapshot reports have none
  let period: ReportContext['period'] = null;
  let periodPreset: PeriodPreset | null = null;
  if (def.filters.includes('period')) {
    const raw =
      query.period || (query.from || query.to ? 'custom' : 'this_month');
    if (!(PERIOD_PRESETS as readonly string[]).includes(raw)) {
      throw new BadRequestException({
        code: 'BAD_PERIOD',
        message: 'Unknown period.',
      });
    }
    periodPreset = raw as PeriodPreset;
    period = resolvePeriod(periodPreset, query.from, query.to, now);
  } else {
    for (const p of PERIOD_PARAMS) if (query[p]) ignored.filters.push(p);
  }

  // Filters: checked values for the supported ones, the rest ignored (AC-34)
  const filters: ReportFilters = {};
  for (const name of FILTER_NAMES) {
    // Spec 0051, AC-19: a model key is one value, and may hold a comma
    const values =
      name === 'model'
        ? query.model?.trim()
          ? [query.model.trim().toLowerCase()]
          : []
        : csv(query[name]);
    if (values.length === 0) continue;
    if (!def.filters.includes(name)) {
      ignored.filters.push(name);
      continue;
    }
    let checked = checkValues(def, name, values);
    if (name === 'status' && def.dateBasis === 'none') {
      // Snapshots hold open tickets only
      const open = checked.filter((v) =>
        OPEN_STATUSES.includes(v as RepairStatus),
      );
      if (open.length !== checked.length) ignored.filters.push('status');
      checked = open;
    }
    if (checked.length > 0) filters[name] = checked;
  }

  const dateBy = option(
    def,
    'dateBy',
    query.dateBy,
    ['created', 'closed', 'due'],
    ignored.filters,
  );
  const group = option(
    def,
    'group',
    query.group,
    ['month', 'year'],
    ignored.filters,
  );

  // Columns (AC-16, AC-33, AC-34)
  const requested = csv(query.cols);
  if (requested.length > MAX_COLUMNS) {
    badRequest(`cols holds at most ${MAX_COLUMNS} columns.`);
  }
  const allowed = allowedColumns(def, ability);
  const byId = new Map(def.columns.map((c) => [c.id, c]));
  const shown: ColumnDef[] = [];
  let hidden = 0;
  for (const id of requested) {
    const col = byId.get(id);
    if (!col) ignored.columns.push(id);
    else if (!allowed.includes(col)) hidden += 1;
    else shown.push(col);
  }
  let columns = shown;
  if (requested.length === 0 || shown.length === 0) {
    columns = allowed.filter((c) => c.default);
    if (requested.length === 0) {
      hidden = def.columns.filter(
        (c) => c.default && !allowed.includes(c),
      ).length;
    }
  }

  // Sort: a column that isn't visible falls back to the default sort (AC-33)
  const wanted = query.sort;
  const visibleSortable = (id: string | undefined) =>
    !!id &&
    Object.hasOwn(def.sorts, id) &&
    columns.some((c) => c.id === id && c.sortable);
  const dir =
    query.dir === 'desc' ? 'desc' : query.dir === 'asc' ? 'asc' : null;
  const sort = visibleSortable(wanted)
    ? { key: wanted as string, dir: dir ?? def.defaultSort.dir }
    : { ...def.defaultSort };

  // Paging (AC-15, AC-16)
  const page = intParam(query.page, 'page', 1);
  const limit = intParam(query.limit, 'limit', DEFAULT_PAGE_SIZE);
  if (page < 1) badRequest('page starts at 1.');
  if (limit < 1 || limit > MAX_PAGE_SIZE) {
    badRequest(`limit is 1 to ${MAX_PAGE_SIZE}.`);
  }
  if (page * limit > MAX_OFFSET_ROWS) {
    badRequest(
      `Paging reaches at most ${MAX_OFFSET_ROWS} rows. Narrow the filters.`,
    );
  }

  return {
    now,
    period,
    periodPreset,
    filters,
    dateBy,
    group,
    columns,
    hiddenForRole: hidden,
    summary: allowedSummary(def, ability),
    sort,
    page,
    limit,
    ignored,
    userId,
    showCosts: canViewCosts(ability),
    showOutsideCosts: holdsAll(ability, [
      'ticket.costs.view',
      'ticket.outsource.costs',
    ]),
    dueSoonHours,
    usualTime,
    scope: scopeSql(ability, userId),
    garages: garagesOf(ability),
  };
}
