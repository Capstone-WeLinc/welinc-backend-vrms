import { dueResultSql } from './report-definitions/ticket-sql';
import { PassThrough } from 'node:stream';
import type { Response } from 'express';
import { BadRequestException } from '@nestjs/common';
import type { AuthUser } from '../../auth/account-check';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import type { NotificationsService } from '../notifications/notifications.service';
import { buildContext, canRunReport, rerunQuery } from './report-context';
import { ReportExportService } from './report-export.service';
import { REPORT_DEFINITIONS, findReport } from './report-registry';
import { filtersInWords } from './report-words';
import { ReportsService } from './reports.service';
import { SavedReportsService } from './saved-reports.service';
import { SubscriptionsService } from './subscriptions.service';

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

describe('the definitions (spec 0041, spec 0049 adds Holds)', () => {
  it('lists the nine keys', () => {
    expect(REPORT_DEFINITIONS.map((d) => d.key)).toEqual([
      'active-repairs',
      'overdue-tickets',
      'repair-tickets',
      'completed-repairs',
      'holds',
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

  // covers: spec 0039 AC-32
  it('shows the labour columns only with reports.labour.view', () => {
    const labour = [
      'loggedHours',
      'ticketsWorked',
      'efficiency',
      'efficiencyBasis',
    ];
    expect(columnsOf('mechanic-workload')).toEqual(
      expect.not.arrayContaining(labour),
    );
    expect(
      columnsOf('mechanic-workload', ability(...base, 'reports.labour.view')),
    ).toEqual(expect.arrayContaining(labour));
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

describe('summary tiles (spec 0041, Headline per report)', () => {
  const tiles = (key: string) =>
    buildContext(findReport(key)!, {}, everything, ME, now, 24).summary;
  const ids = (key: string) => tiles(key).map((t) => t.id);

  it('orders each report so the first tile is the headline', () => {
    const first = Object.fromEntries(
      REPORT_DEFINITIONS.map((d) => [d.key, ids(d.key)[0]]),
    );
    expect(first).toEqual({
      'active-repairs': 'inShop',
      'overdue-tickets': 'overdue',
      'repair-tickets': 'tickets',
      'completed-repairs': 'onTimePercent',
      'repairs-per-vehicle': 'trucks',
      'repair-costs': 'totalSpend',
      'mechanic-workload': 'closed',
      'outsourced-repairs': 'jobs',
      holds: 'holds',
    });
  });

  it('gives Completed repairs a late tile after closed', () => {
    expect(ids('completed-repairs')).toEqual([
      'onTimePercent',
      'closed',
      'late',
      'avgTurnaround',
      'totalCost',
    ]);
    expect(tiles('completed-repairs')[0].label).toBe('Closed on time');
  });

  it('sets the drills named in the table', () => {
    const drills = Object.fromEntries(
      REPORT_DEFINITIONS.flatMap((d) =>
        tiles(d.key)
          .filter((t) => t.drill)
          .map((t) => [`${d.key}/${t.id}`, t.drill]),
      ),
    );
    expect(drills).toEqual({
      'active-repairs/overdue': { filter: 'dueResult', value: 'OVERDUE' },
      'overdue-tickets/criticalOrHigh': {
        filter: 'priority',
        value: 'CRITICAL,HIGH',
      },
      'completed-repairs/late': { filter: 'dueResult', value: 'LATE' },
      'outsourced-repairs/late': { filter: 'dueResult', value: 'LATE' },
    });
  });
});

describe('Comeback and Fixed first time filters and columns (spec 0043, AC-14)', () => {
  const completed = findReport('completed-repairs')!;
  const tickets = findReport('repair-tickets')!;
  const perVehicle = findReport('repairs-per-vehicle')!;

  it('offers repeatRepair and fixedFirstTime on Completed repairs and rejects bad values with BAD_FILTER', () => {
    expect(completed.filters).toEqual(
      expect.arrayContaining(['repeatRepair', 'fixedFirstTime']),
    );
    const yesNo = buildContext(
      completed,
      { repeatRepair: 'yes', fixedFirstTime: 'no' },
      everything,
      ME,
      now,
      24,
    );
    expect(yesNo.filters.repeatRepair).toEqual(['yes']);
    expect(yesNo.filters.fixedFirstTime).toEqual(['no']);
    expect(
      rerunQuery({ repeatRepair: 'yes', fixedFirstTime: 'no' }, yesNo),
    ).toContain('repeatRepair=yes');
    expect(completed.source(yesNo).sql).toContain('repeat_of_issue_id');
    expect(completed.source(yesNo).sql).toContain('first_returned_at');

    // Both values together apply no extra WHERE clause
    const both = buildContext(
      completed,
      { repeatRepair: 'yes,no', fixedFirstTime: 'yes,no' },
      everything,
      ME,
      now,
      24,
    );
    expect(completed.source(both).sql).not.toContain('repeat_of_issue_id');
    expect(completed.source(both).sql).not.toContain('first_returned_at');

    let caught: unknown;
    try {
      buildContext(
        completed,
        { repeatRepair: 'maybe' },
        everything,
        ME,
        now,
        24,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).getResponse()).toMatchObject({
      code: 'BAD_FILTER',
    });
  });

  it('writes "Comeback" and "Fixed first time" in filtersInWords', async () => {
    const ctx = buildContext(
      completed,
      {
        period: 'custom',
        from: '2026-11-01',
        to: '2026-12-01',
        repeatRepair: 'yes',
        fixedFirstTime: 'no',
      },
      everything,
      ME,
      now,
      24,
    );
    const words = await filtersInWords({} as PrismaService, completed, ctx);
    expect(words).toContain('Comeback: Yes');
    expect(words).toContain('Fixed first time: No');
    expect(words).not.toMatch(/repeat/i);
  });

  it('uses Comeback labels and issue-outcome-sql on Repair tickets and Repairs per vehicle', () => {
    const repeatCol = tickets.columns.find((c) => c.id === 'repeatRepair');
    expect(repeatCol?.label).toBe('Comeback');
    const ticketsSql = tickets.source(
      buildContext(tickets, {}, everything, ME, now, 24),
    ).sql;
    expect(ticketsSql).toContain('repeat_of_issue_id');
    expect(ticketsSql).not.toContain('is_repeat_repair');

    const vehicleCol = perVehicle.columns.find((c) => c.id === 'repeatRepairs');
    const vehicleTile = perVehicle.summary.find(
      (s) => s.id === 'repeatRepairs',
    );
    expect(vehicleCol?.label).toBe('Comebacks');
    expect(vehicleTile?.label).toBe('Comebacks');
    const vehicleSql = perVehicle.source(
      buildContext(perVehicle, {}, everything, ME, now, 24),
    ).sql;
    expect(vehicleSql).toContain('repeat_of_issue_id');
    expect(vehicleSql).not.toContain('is_repeat_repair');
  });

  it('supports repeatRepair and fixedFirstTime across saved reports, schedules and exported files', async () => {
    const actor: AuthUser = {
      sub: ME,
      email: 'ops@welinc.com',
      name: 'Ops',
      system: 'VRMS',
      roles: [{ role: 'ADMIN', system: 'VRMS' }],
    };
    const exportAbility = ability(
      ...base,
      'reports.export',
      'ticket.costs.view',
    );
    const settings = new FakeSettings();

    const audits: { changes: { field: string; after: string | null }[] }[] = [];
    const tx = {
      $executeRaw: jest.fn(() => Promise.resolve(1)),
      $queryRaw: jest.fn((strings: TemplateStringsArray) => {
        const text = strings.join('?');
        if (text.includes('COUNT(*)::int AS n')) {
          return Promise.resolve([{ n: 0 }]);
        }
        return Promise.resolve([]);
      }),
      savedReport: {
        count: jest.fn(() => Promise.resolve(0)),
        create: jest.fn(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve({
            id: '44444444-4444-4444-8444-444444444444',
            ...data,
          }),
        ),
      },
      reportSubscription: {
        findMany: jest.fn(() => Promise.resolve([])),
        create: jest.fn(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve({
            id: '55555555-5555-4555-8555-555555555555',
            pausedReason: null,
            savedReport: null,
            ...data,
          }),
        ),
      },
      auditLog: {
        create: jest.fn(({ data }: { data: (typeof audits)[number] }) => {
          audits.push(data);
          return Promise.resolve(data);
        }),
      },
    };
    const prisma = {
      $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      auditLog: tx.auditLog,
    } as unknown as PrismaService;
    const reportsService = new ReportsService(prisma, settings);
    const savedService = new SavedReportsService(prisma, reportsService, {
      notify: jest.fn(),
    } as unknown as NotificationsService);
    const subsService = new SubscriptionsService(
      prisma,
      settings,
      reportsService,
      savedService,
    );
    const exportService = new ReportExportService(
      prisma,
      settings,
      reportsService,
      savedService,
    );

    const saved = await savedService.create(
      {
        reportKey: 'completed-repairs',
        name: 'Missed first time comebacks',
        filters: {
          period: 'last_month',
          repeatRepair: 'yes',
          fixedFirstTime: 'no',
        },
        columns: ['ticketId', 'plate'],
        sort: { column: 'closed', dir: 'desc' },
      },
      actor,
      exportAbility,
      now,
    );
    expect(saved.filters).toEqual({
      period: 'last_month',
      repeatRepair: 'yes',
      fixedFirstTime: 'no',
    });

    const sub = await subsService.create(
      {
        reportKey: 'completed-repairs',
        frequency: 'MONTHLY',
        filters: { repeatRepair: 'yes', fixedFirstTime: 'no' },
      },
      ME,
      exportAbility,
      now,
    );
    expect(sub.filters).toBe('Comeback: Yes; Fixed first time: No');

    const stream = new PassThrough();
    const res = Object.assign(stream, {
      headersSent: false,
      status(this: { headersSent: boolean }) {
        this.headersSent = true;
        return this;
      },
      setHeader: () => undefined,
    }) as unknown as Response;

    await exportService.export(
      'completed-repairs',
      { format: 'csv', repeatRepair: 'yes', fixedFirstTime: 'no' },
      exportAbility,
      actor,
      res,
      now,
    );
    const exportAudit = audits[audits.length - 1];
    const filterChange = exportAudit.changes.find((c) => c.field === 'filters');
    expect(filterChange?.after).toContain('Comeback: Yes');
    expect(filterChange?.after).toContain('Fixed first time: No');
  });

  // Spec 0049, AC-14: On hold counts from its open hold's expected date in every due reader
  it('reads the open hold for On hold in the due result and the Overdue tickets report', () => {
    const overdue = REPORT_DEFINITIONS.find(
      (d) => d.key === 'overdue-tickets',
    )!;
    const active = REPORT_DEFINITIONS.find((d) => d.key === 'active-repairs')!;
    for (const def of [overdue, active]) {
      const { sql } = def.source(
        buildContext(def, {}, everything, ME, now, 24),
      );
      expect(sql).toContain('FROM ticket_holds h');
      expect(sql).toContain('h.ended_at IS NULL');
    }
    const due = dueResultSql({ now, dueSoonHours: 24 }).sql;
    // The hold branch comes before the due date ones, and On hold is never Due soon
    expect(due.indexOf("'ON_HOLD' AND")).toBeLessThan(
      due.indexOf("'NO_DUE_DATE'"),
    );
    expect(due.indexOf("'ON_HOLD' THEN 'ON_TRACK'")).toBeLessThan(
      due.indexOf("THEN 'DUE_SOON'"),
    );
  });
});
