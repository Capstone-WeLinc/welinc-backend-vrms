import { BadRequestException } from '@nestjs/common';
import { PDFDocument } from 'pdf-lib';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import type { PrismaService } from '../../shared/prisma.service';
import type { SettingsService } from '../../settings/settings.service';
import { buildContext } from './report-context';
import { findReport } from './report-registry';
import { tileValue } from './report-subscriptions.job';
import { ReportsService } from './reports.service';
import { durationText } from './writers/format';
import { buildReportPdf } from './writers/pdf';

// Spec 0049, AC-24: the Holds report, its by reason breakdown and the two Repair tickets columns

const ME = '11111111-1111-4111-8111-111111111111';
const now = new Date('2026-12-11T06:00:00Z');
const REASON = '22222222-2222-4222-8222-222222222222';
const ability = (...keys: PermissionKey[]) =>
  buildAbility(ME, new Set<PermissionKey>(['reports.view', ...keys]));
const holds = findReport('holds')!;
const ctxOf = (query: Record<string, string> = {}) =>
  buildContext(
    holds,
    query,
    ability('ticket.view', 'ticket.view_all'),
    ME,
    now,
    24,
  );

describe('Holds report definition', () => {
  it('runs under reports.view in Repairs, on the hold start date', () => {
    expect(holds.group).toBe('Repairs');
    expect(holds.dateBasis).toBe('started');
    expect(holds.filters).toEqual([
      'period',
      'garageId',
      'reasonId',
      'decision',
    ]);
    expect(holds.columns.map((c) => c.id)).toEqual([
      'ticketId',
      'plate',
      'garage',
      'reason',
      'parts',
      'placedBy',
      'started',
      'ended',
      'timeOnHold',
      'expected',
      'decision',
      'endCause',
      'late',
    ]);
    expect(holds.summary.map((s) => s.id)).toEqual([
      'holds',
      'totalTime',
      'lateShare',
      'topReason',
    ]);
  });

  it('puts the period on started_at and the reason and decision on the hold itself', () => {
    const { sql, values } = holds.source(
      ctxOf({
        period: 'custom',
        from: '2026-12-01',
        to: '2026-12-10',
        reasonId: REASON,
        decision: 'PENDING,CONFIRMED',
      }),
    );
    expect(sql).toContain('JOIN ticket_holds h ON h.repair_ticket_id = t.id');
    expect(sql).toContain('h.started_at');
    expect(sql).toContain('h.reason_id = ANY(');
    expect(sql).toContain('h.decision::text = ANY(');
    expect(values).toContainEqual([REASON]);
    expect(values).toContainEqual(['PENDING', 'CONFIRMED']);
    // An open hold counts to now, and late is past the expected date (ended or now)
    expect(sql).toContain('COALESCE(h.ended_at,');
    expect(sql).toContain('> h.expected_at');
  });

  it('rejects an unknown decision with BAD_FILTER', () => {
    expect(() => ctxOf({ decision: 'MAYBE' })).toThrow(BadRequestException);
  });

  it('ignores the decision filter on reports that do not offer it', () => {
    const ctx = buildContext(
      findReport('repair-tickets')!,
      { decision: 'PENDING' },
      ability('ticket.view_all'),
      ME,
      now,
      24,
    );
    expect(ctx.filters.decision).toBeUndefined();
    expect(ctx.ignored.filters).toContain('decision');
  });

  it('sorts the breakdown by total time and follows the same filters', async () => {
    const queries: string[] = [];
    const tx = {
      $queryRaw: jest.fn((strings: TemplateStringsArray) => {
        queries.push(strings.join('?'));
        return Promise.resolve([]);
      }),
    };
    const out = await holds.breakdown!(
      tx as never,
      ctxOf({ reasonId: REASON }),
    );
    expect(out.title).toBe('Time on hold by reason');
    expect(out.columns.map((c) => c.id)).toEqual([
      'reason',
      'holds',
      'totalTime',
      'avgTime',
      'lateShare',
    ]);
    expect(queries[0]).toContain('GROUP BY r."reason"');
    expect(queries[0]).toContain('ORDER BY SUM(r."timeOnHold") DESC');
    const args = tx.$queryRaw.mock.calls[0] as unknown[];
    expect(JSON.stringify(args)).toContain(REASON);
  });
});

describe('Repair tickets: Time on hold and Holds (spec 0049, AC-24)', () => {
  const def = findReport('repair-tickets')!;

  it('offers the two columns off by default', () => {
    const timeOnHold = def.columns.find((c) => c.id === 'timeOnHold')!;
    const holdCount = def.columns.find((c) => c.id === 'holdCount')!;
    expect(timeOnHold).toMatchObject({ type: 'duration', default: false });
    expect(holdCount).toMatchObject({ type: 'int', default: false });
  });

  it('leaves rejected holds out of both', () => {
    const { sql } = def.source(
      buildContext(def, {}, ability('ticket.view_all'), ME, now, 24),
    );
    expect(sql).toContain('AS "timeOnHold"');
    expect(sql).toContain('AS "holdCount"');
    expect(sql.match(/h\.decision <> 'REJECTED'/g)).toHaveLength(2);
  });
});

describe('Holds report preview and files', () => {
  function service() {
    const tx = {
      $executeRaw: jest.fn(() => Promise.resolve(0)),
      $queryRaw: jest.fn((strings: TemplateStringsArray) => {
        const text = strings.join('?');
        if (text.includes('COUNT(*)::int AS n FROM'))
          return Promise.resolve([{ n: 1 }]);
        if (text.includes('AS "topReason"')) {
          return Promise.resolve([
            {
              holds: 4,
              totalTime: 3180,
              late: 1,
              lateShare: 25,
              topReason: 'Waiting for parts',
            },
          ]);
        }
        if (text.includes('GROUP BY r."reason"')) {
          return Promise.resolve([
            {
              reason: 'Waiting for parts',
              holds: 3,
              totalTime: 3000,
              avgTime: 1000,
              lateShare: 33.3,
            },
          ]);
        }
        return Promise.resolve([
          { _id: 'h1', _ticket: 'ticket-uuid', ticketId: 'R-1', reason: 'X' },
        ]);
      }),
    };
    return new ReportsService(
      {
        $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      } as unknown as PrismaService,
      { get: () => 24 } as unknown as SettingsService,
    );
  }

  it('returns the breakdown and the top reason as text', async () => {
    const out = await service().preview(
      'holds',
      { cols: 'ticketId,reason' },
      ability('ticket.view_all'),
      ME,
      now,
    );
    expect(out.rows).toEqual([
      { ticketId: 'R-1', reason: 'X', ticketUuid: 'ticket-uuid' },
    ]);
    expect(out.summary.find((s) => s.id === 'topReason')?.value).toBe(
      'Waiting for parts',
    );
    expect(out.summary.find((s) => s.id === 'lateShare')?.ratio).toEqual({
      count: 1,
      of: 4,
    });
    expect(out.breakdown?.rows).toHaveLength(1);
    expect(out.breakdown?.title).toBe('Time on hold by reason');
  });

  it('leaves the breakdown out on a report without one', async () => {
    const out = await service().preview(
      'overdue-tickets',
      {},
      ability('ticket.view_all'),
      ME,
      now,
    );
    expect(out).not.toHaveProperty('breakdown');
  });

  it('writes the breakdown as a PDF section', async () => {
    const columns = [
      { id: 'ticketId', label: 'Ticket ID', type: 'text' as const },
    ];
    const base = {
      title: 'Holds',
      filters: 'Started date',
      exported: 'Exported',
      summary: [{ label: 'Holds', value: '1' }],
      columns,
      rows: [{ ticketId: 'R-1' }],
      totals: null,
    };
    const many = Array.from({ length: 60 }, (_, i) => ({ ticketId: `R-${i}` }));
    const plain = await PDFDocument.load(
      await buildReportPdf({ ...base, rows: many }),
    );
    const withBreakdown = await PDFDocument.load(
      await buildReportPdf({
        ...base,
        rows: many,
        breakdown: {
          title: 'Time on hold by reason',
          columns: [
            { id: 'reason', label: 'Reason', type: 'text' },
            { id: 'totalTime', label: 'Total time on hold', type: 'duration' },
          ],
          rows: Array.from({ length: 30 }, (_, i) => ({
            reason: `Reason ${i}`,
            totalTime: 90,
          })),
        },
      }),
    );
    expect(withBreakdown.getPageCount()).toBeGreaterThan(plain.getPageCount());
  });
});

describe('duration text (spec 0049, AC-24)', () => {
  it.each([
    [0, '0 min'],
    [45, '45 min'],
    [120, '2 h'],
    [5 * 60 + 20, '5 h 20 min'],
    [24 * 60, '1 d'],
    [3 * 24 * 60 + 59, '3 d'],
    [(2 * 24 + 5) * 60 + 30, '2 d 5 h'],
    [-10, '0 min'],
    [Number.NaN, '0 min'],
  ])('%i minutes read "%s"', (minutes, text) => {
    expect(durationText(minutes)).toBe(text);
  });

  it('shows a text tile as it is and a duration tile in days and hours in messages', () => {
    expect(tileValue('Waiting for parts', 'text')).toBe('Waiting for parts');
    expect(tileValue(3180, 'duration')).toBe('2 d 5 h');
    expect(tileValue(null, 'duration')).toBe('none');
  });
});
