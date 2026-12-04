import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { buildContext, canRunReport } from './report-context';
import { REPORT_DEFINITIONS, findReport } from './report-registry';

const ME = '11111111-1111-4111-8111-111111111111';
const now = new Date('2026-12-05T06:00:00Z');
const ability = (...keys: PermissionKey[]) => buildAbility(ME, new Set(keys));
const base: PermissionKey[] = [
  'reports.view',
  'ticket.view',
  'ticket.view_all',
  'mechanics.view',
];
const everything = ability(
  ...base,
  'ticket.costs.view',
  'ticket.outsource.costs',
);
const columnsOf = (key: string, a = everything) =>
  buildContext(findReport(key)!, {}, a, ME, now, 24).columns.map((c) => c.id);

describe('the eight definitions (spec 0041)', () => {
  it('lists the eight keys', () => {
    expect(REPORT_DEFINITIONS.map((d) => d.key)).toEqual([
      'active-repairs',
      'overdue-tickets',
      'repair-tickets',
      'completed-repairs',
      'repairs-per-vehicle',
      'repair-costs',
      'outsourced-repairs',
      'mechanic-workload',
    ]);
  });

  it.each(REPORT_DEFINITIONS.map((d) => [d.key, d]))(
    '%s: every sortable column has a sort that reads a selected column, and builds its SQL',
    (_, def) => {
      const ctx = buildContext(def, {}, everything, ME, now, 24);
      const { sql } = def.source(ctx);
      expect(def.sorts[def.defaultSort.key]).toBeDefined();
      for (const column of def.columns) {
        expect(sql).toContain(`"${column.id}"`);
        if (column.sortable) expect(def.sorts[column.id]).toBeDefined();
      }
      for (const sort of Object.values(def.sorts)) {
        expect(sql).toContain(`"${sort.column}"`);
      }
      expect(sql).toContain('"_id"');
    },
  );

  it('Repair costs needs ticket.costs.view; Mechanic workload needs mechanics.view', () => {
    expect(canRunReport(findReport('repair-costs')!, ability(...base))).toBe(
      false,
    );
    expect(
      canRunReport(findReport('mechanic-workload')!, ability('reports.view')),
    ).toBe(false);
  });

  it('drops money without ticket.costs.view (AC-33)', () => {
    const none = ability(...base);
    expect(columnsOf('repair-tickets', none)).not.toEqual(
      expect.arrayContaining(['total']),
    );
    for (const key of ['parts', 'labour', 'shopCost', 'total']) {
      expect(columnsOf('repair-tickets', none)).not.toContain(key);
    }
  });

  it('drops outside shop job money without ticket.outsource.costs (AC-33)', () => {
    const noShop = ability(...base, 'ticket.costs.view');
    expect(columnsOf('repair-tickets', noShop)).toContain('total');
    expect(columnsOf('repair-tickets', noShop)).not.toContain('shopCost');
    for (const key of ['authorized', 'finalCost', 'overBy']) {
      expect(columnsOf('outsourced-repairs', noShop)).not.toContain(key);
    }
  });

  it('offers optional columns off by default (AC-6)', () => {
    expect(columnsOf('repair-tickets')).not.toContain('driver');
  });

  it('takes dateBy and group only where offered', () => {
    const tickets = buildContext(
      findReport('repair-tickets')!,
      { dateBy: 'due' },
      everything,
      ME,
      now,
      24,
    );
    expect(tickets.dateBy).toBe('due');
    const costs = buildContext(
      findReport('repair-costs')!,
      { group: 'year', dateBy: 'due' },
      everything,
      ME,
      now,
      24,
    );
    expect(costs.group).toBe('year');
    expect(costs.ignored.filters).toEqual(['dateBy']);
  });
});
