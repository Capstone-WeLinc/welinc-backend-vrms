import { describe, expect, it } from '@jest/globals';
import { findReport } from '../modules/reports/report-registry';
import { DAY } from '../../prisma/seeds/random';
import {
  EXPORTS,
  exportRow,
  lastSend,
  SAVED,
  SUBSCRIPTIONS,
} from '../../prisma/seeds/reports.seed';

// Spec 0041, AC-43: the seeded saved reports, subscriptions and export trail.

const NOW = Date.UTC(2026, 11, 5, 3, 0); // Saturday 5 Dec 2026, 11:00 Manila
const saved = new Map(
  SAVED.map((s) => [s.key, { id: `id-${s.key}`, name: s.name }]),
);
const rows = EXPORTS.map((e) => exportRow(e, NOW, saved));
const after = (r: (typeof rows)[number], field: string) =>
  (r.changes as { field: string; after: string | null }[]).find(
    (c) => c.field === field,
  )?.after;

describe('reports seed', () => {
  it('has the saved reports of AC-43', () => {
    expect(SAVED.map((s) => [s.owner, s.shared])).toEqual([
      ['admin', true],
      ['admin', true],
      ['chief', false],
    ]);
    expect(SAVED[0].columns[0]).toBe('total');
    expect(SAVED[1].filters['priority']).toBe('CRITICAL,HIGH');
  });

  it('uses only real reports, columns, filters and sorts', () => {
    for (const s of SAVED) {
      const def = findReport(s.reportKey);
      expect(def).toBeDefined();
      const ids = def!.columns.map((c) => c.id);
      s.columns.forEach((c) => expect(ids).toContain(c));
      expect(Object.keys(def!.sorts)).toContain(s.sort.column);
      for (const f of Object.keys(s.filters)) {
        expect(def!.filters as string[]).toContain(f);
      }
      if (s.garageName) expect(def!.filters as string[]).toContain('garageId');
    }
  });

  it('subscribes the Chief daily and the Admin monthly, on allowed cadences', () => {
    expect(
      SUBSCRIPTIONS.map((s) => [s.owner, s.reportKey, s.frequency]),
    ).toEqual([
      ['chief', 'overdue-tickets', 'DAILY'],
      ['chief', 'active-repairs', 'DAILY'],
      ['admin', 'repair-costs', 'MONTHLY'],
    ]);
    for (const s of SUBSCRIPTIONS) {
      expect(findReport(s.reportKey)!.frequencies).toContain(s.frequency);
    }
  });

  it('reads the last send from the cadence rules', () => {
    const daily = lastSend('DAILY', new Date(NOW));
    expect(daily.slot.toISOString()).toBe('2026-12-04T23:00:00.000Z'); // 7:00 Manila today
    const monthly = lastSend('MONTHLY', new Date(NOW));
    expect(monthly.covered.from.toISOString()).toBe('2026-10-31T16:00:00.000Z');
  });

  it('writes 25 export rows from the two people over 60 days', () => {
    expect(rows).toHaveLength(25);
    expect(new Set(rows.map((r) => r.action))).toEqual(
      new Set(['REPORT_EXPORTED']),
    );
    expect(rows.filter((r) => r.actorRole === 'CHIEF_MECHANIC')).toHaveLength(
      15,
    );
    expect(rows.filter((r) => r.actorRole === 'ADMIN')).toHaveLength(10);
    for (const r of rows) {
      expect(+r.createdAt).toBeLessThan(NOW);
      expect(+r.createdAt).toBeGreaterThan(NOW - 61 * DAY);
      // Sunday is a day off
      expect(new Date(+r.createdAt + 8 * 3_600_000).getUTCDay()).not.toBe(0);
    }
  });

  it('mixes formats and holds one failed PDF', () => {
    const formats = new Set(rows.map((r) => after(r, 'format')));
    expect(formats).toEqual(new Set(['csv', 'xlsx', 'pdf']));
    const failed = rows.filter((r) => after(r, 'outcome') !== 'ok');
    expect(failed).toHaveLength(1);
    expect(after(failed[0], 'format')).toBe('pdf');
    expect(after(failed[0], 'outcome')).toBe('failed: PDF_TOO_MANY_ROWS');
    expect(Number(after(failed[0], 'rows'))).toBeGreaterThan(2000);
  });

  it('names the saved report on the exports made from it', () => {
    const fromSaved = rows.filter((r) => after(r, 'savedReportName'));
    expect(fromSaved).toHaveLength(3);
    expect(after(fromSaved[0], 'fileName')).toMatch(
      /^vrms_monthly-garage-costs_/,
    );
  });
});
