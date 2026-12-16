import { BadRequestException } from '@nestjs/common';
import {
  buildAbility,
  type AppAbility,
} from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { buildContext, scopeSql, canRunReport } from './report-context';
import { completedRepairs } from './report-definitions/completed-repairs';
import { overdueTickets as def } from './report-definitions/overdue-tickets';

const ME = '11111111-1111-4111-8111-111111111111';
const GARAGE = '22222222-2222-4222-8222-222222222222';
const now = new Date('2026-12-05T06:00:00Z');

function ability(...keys: PermissionKey[]): AppAbility {
  return buildAbility(ME, new Set(keys));
}
const admin = ability('reports.view', 'ticket.view_all', 'ticket.costs.view');

function ctx(query: Record<string, string>, a: AppAbility = admin) {
  return buildContext(def, query, a, ME, now, 24);
}

describe('buildContext on Overdue tickets', () => {
  it('keeps a truck model key whole and lowercased on Completed repairs, ignores it elsewhere (spec 0051, AC-19)', () => {
    const q = { model: 'Isuzu Forward, FRR' };
    const c = buildContext(completedRepairs, q, admin, ME, now, 24);
    expect(c.filters.model).toEqual(['isuzu forward, frr']);
    expect(ctx(q).ignored.filters).toEqual(['model']);
  });

  it('shows the default columns in definition order and sorts most overdue first', () => {
    const c = ctx({});
    expect(c.columns.map((x) => x.id)).toEqual(def.columns.map((x) => x.id));
    expect(c.sort).toEqual({ key: 'daysOverdue', dir: 'desc' });
    expect(c.period).toBeNull();
    expect(c.page).toBe(1);
    expect(c.limit).toBe(50);
  });

  it('keeps requested columns in requested order and reports unknown ones (AC-34)', () => {
    const c = ctx({ cols: 'ticketId,nope,plate' });
    expect(c.columns.map((x) => x.id)).toEqual(['ticketId', 'plate']);
    expect(c.ignored.columns).toEqual(['nope']);
  });

  it('falls back to the default columns when nothing requested is usable', () => {
    expect(ctx({ cols: 'nope' }).columns).toHaveLength(def.columns.length);
  });

  it('ignores a filter the report does not support and a period on a snapshot (AC-34)', () => {
    const c = ctx({
      vehicleId: GARAGE,
      period: 'last_month',
      from: '2026-01-01',
    });
    expect(c.filters.vehicleId).toBeUndefined();
    expect(c.ignored.filters).toEqual(['period', 'from', 'vehicleId']);
  });

  it('keeps only open statuses on a snapshot', () => {
    const c = ctx({ status: 'IN_PROGRESS,CLOSED' });
    expect(c.filters.status).toEqual(['IN_PROGRESS']);
    expect(c.ignored.filters).toContain('status');
  });

  it('splits multi values and rejects bad ones with 400', () => {
    expect(ctx({ priority: 'HIGH,CRITICAL' }).filters.priority).toEqual([
      'HIGH',
      'CRITICAL',
    ]);
    expect(() => ctx({ priority: 'URGENT' })).toThrow(BadRequestException);
    expect(() => ctx({ garageId: 'not-an-id' })).toThrow(BadRequestException);
    expect(() => ctx({ sourcing: 'both' })).toThrow(BadRequestException);
  });

  it('sorts by a shown sortable column, in the asked direction', () => {
    expect(ctx({ sort: 'plate', dir: 'asc' }).sort).toEqual({
      key: 'plate',
      dir: 'asc',
    });
  });

  it('falls back to the default sort for an unknown, unsortable or hidden column (AC-33)', () => {
    const fallback = { key: 'daysOverdue', dir: 'desc' };
    expect(ctx({ sort: 'mechanics' }).sort).toEqual(fallback);
    expect(ctx({ sort: 'zzz' }).sort).toEqual(fallback);
    expect(ctx({ sort: 'plate', cols: 'ticketId' }).sort).toEqual(fallback);
  });

  it.each([
    [{ page: '0' }],
    [{ page: 'x' }],
    [{ limit: '101' }],
    [{ limit: '0' }],
    [{ page: '2001', limit: '50' }],
    [{ cols: Array.from({ length: 41 }, (_, i) => `c${i}`).join(',') }],
  ])('answers 400 for paging or columns out of range %j', (query) => {
    expect(() => ctx(query)).toThrow(BadRequestException);
  });

  it('allows the last page that fits 100,000 rows', () => {
    expect(ctx({ page: '2000', limit: '50' }).page).toBe(2000);
  });
});

describe('row scope (AC-32)', () => {
  const sqlText = (a: AppAbility) => scopeSql(a, ME).sql;

  it('is everything with ticket.view_all', () => {
    expect(sqlText(ability('ticket.view', 'ticket.view_all'))).toBe('TRUE');
  });

  it('is the assigned tickets with only ticket.view', () => {
    const sql = scopeSql(ability('ticket.view', 'reports.view'), ME);
    expect(sql.sql).toContain('ticket_assignments');
    expect(sql.values).toEqual([ME]);
  });

  it('is nothing when the caller reads no tickets', () => {
    expect(sqlText(ability('reports.view'))).toBe('FALSE');
  });
});

describe('report rights (AC-31, AC-33)', () => {
  it('needs reports.view', () => {
    expect(canRunReport(def, ability('ticket.view_all'))).toBe(false);
    expect(canRunReport(def, ability('reports.view'))).toBe(true);
  });

  it('the Overdue columns hold no money, so costs change nothing', () => {
    const none = buildContext(def, {}, ability('reports.view'), ME, now, 24);
    expect(none.hiddenForRole).toBe(0);
    expect(none.showCosts).toBe(false);
  });
});

// Spec 0046, AC-21: a limited holder's report scope holds their garages' tickets and their own.
describe('scopeSql with garages (spec 0046)', () => {
  const GARAGE = 'aaaaaaaa-0000-4000-8000-000000000001';
  it('adds the garage list to the assigned tickets for a limited holder', () => {
    const limited = buildAbility(
      ME,
      new Set<PermissionKey>(['ticket.view_all']),
      [GARAGE],
    );
    const sql = scopeSql(limited, ME);
    expect(sql.sql).toContain('t.garage_id IN');
    expect(sql.sql).toContain('ticket_assignments');
    expect(sql.values).toContain(GARAGE);
  });

  it('keeps only assigned tickets for a limited holder with no garage (AC-6)', () => {
    const none = buildAbility(
      ME,
      new Set<PermissionKey>(['ticket.view_all']),
      [],
    );
    const sql = scopeSql(none, ME);
    expect(sql.sql).toContain('FALSE OR');
    expect(sql.sql).toContain('ticket_assignments');
  });

  it('keeps TRUE for a caller with every garage', () => {
    const admin = buildAbility(
      ME,
      new Set<PermissionKey>(['ticket.view_all']),
      null,
    );
    expect(scopeSql(admin, ME).sql).toBe('TRUE');
  });
});
