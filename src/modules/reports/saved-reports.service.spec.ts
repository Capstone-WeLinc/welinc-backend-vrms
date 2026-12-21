import {
  ForbiddenException,
  NotFoundException,
  type HttpException,
} from '@nestjs/common';
import type { SavedReport } from '@prisma/client';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import type { PrismaService } from '../../shared/prisma.service';
import type { SettingsService } from '../../settings/settings.service';
import type { NotificationsService } from '../notifications/notifications.service';
import { ReportsService } from './reports.service';
import { SavedReportsService } from './saved-reports.service';

// covers: spec 0041 AC-27 to AC-30, AC-33 and AC-34

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-05T01:00:00.000Z');
const user = {
  sub: ME,
  email: 'vrms.admin@welinc.com',
  name: 'Victor Ramos',
  roles: [{ role: 'ADMIN', system: 'VRMS' }],
  system: 'VRMS' as const,
};
const ability = (...keys: PermissionKey[]) =>
  buildAbility(ME, new Set<PermissionKey>(['reports.view', ...keys]));

const row = (over: Partial<SavedReport> = {}): SavedReport => ({
  id: ID,
  ownerUserId: ME,
  ownerName: 'Victor Ramos',
  reportKey: 'overdue-tickets',
  name: 'Critical and high overdue',
  description: null,
  filters: { priority: 'CRITICAL,HIGH' },
  columns: ['plate'],
  sort: { column: 'plate', dir: 'asc' },
  shared: false,
  sharedAt: null,
  updatedByUserId: ME,
  updatedByName: 'Victor Ramos',
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

function setup(
  stored: SavedReport | null = row(),
  {
    owned = 0,
    count = 1,
    subscribers = [] as { id: string; userId: string }[],
  } = {},
) {
  const audits: { action: string; changes: { field: string }[] }[] = [];
  const created: Record<string, unknown>[] = [];
  const savedReport = {
    findUnique: jest.fn(() => Promise.resolve(stored)),
    findUniqueOrThrow: jest.fn(() => Promise.resolve(stored)),
    findMany: jest.fn(() => Promise.resolve(stored ? [stored] : [])),
    count: jest.fn(() => Promise.resolve(owned)),
    create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
      created.push(data);
      return Promise.resolve({ ...row(), ...data });
    }),
    updateMany: jest.fn(() => Promise.resolve({ count })),
    delete: jest.fn(() => Promise.resolve(stored)),
  };
  const reportSubscription = {
    findMany: jest.fn(() => Promise.resolve(subscribers)),
    deleteMany: jest.fn(() => Promise.resolve({ count: subscribers.length })),
  };
  const notify = jest.fn(() => Promise.resolve({}));
  const tx = {
    savedReport,
    reportSubscription,
    $executeRaw: jest.fn(() => Promise.resolve(1)),
    auditLog: {
      create: jest.fn(({ data }: { data: (typeof audits)[number] }) => {
        audits.push(data);
        return Promise.resolve(data);
      }),
    },
  };
  const prisma = {
    savedReport,
    $transaction: (run: (t: typeof tx) => unknown) => run(tx),
  } as unknown as PrismaService;
  const service = new SavedReportsService(
    prisma,
    new ReportsService(prisma, {} as SettingsService),
    { notify } as unknown as NotificationsService,
  );
  return {
    service,
    savedReport,
    reportSubscription,
    notify,
    audits,
    created,
  };
}

const dto = {
  reportKey: 'overdue-tickets',
  name: 'My overdue',
  filters: { priority: 'HIGH' },
  columns: ['plate'],
  sort: { column: 'plate', dir: 'asc' as const },
};

const code = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (error) {
    return ((error as HttpException).getResponse() as { code?: string }).code;
  }
  return 'resolved';
};

describe('SavedReportsService (spec 0041)', () => {
  it('saves a report with one SAVED_REPORT_CREATED row (AC-27, AC-30)', async () => {
    const { service, audits, created } = setup();
    await service.create(dto, user, ability(), NOW);
    expect(created[0]).toMatchObject({
      ownerUserId: ME,
      shared: false,
      filters: { priority: 'HIGH' },
    });
    expect(audits.map((a) => a.action)).toEqual(['SAVED_REPORT_CREATED']);
  });

  it('refuses the 51st saved report (AC-27)', async () => {
    const { service } = setup(row(), { owned: 50 });
    expect(await code(service.create(dto, user, ability(), NOW))).toBe(
      'SAVED_REPORT_LIMIT',
    );
  });

  it('refuses unknown columns and filters the report lacks', async () => {
    const { service } = setup();
    expect(
      await code(
        service.create({ ...dto, columns: ['nope'] }, user, ability(), NOW),
      ),
    ).toBe('BAD_FILTER');
    expect(
      await code(
        service.create(
          { ...dto, filters: { period: 'last_month' } },
          user,
          ability(),
          NOW,
        ),
      ),
    ).toBe('BAD_FILTER');
  });

  it("hides another person's private report, even from reports.manage (AC-29)", async () => {
    const { service } = setup(row({ ownerUserId: OTHER }));
    await expect(
      service.get(ID, ME, ability('reports.manage')),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lets only reports.manage change a shared report of someone else (AC-29)', async () => {
    const shared = row({ ownerUserId: OTHER, shared: true });
    const change = { lastUpdatedAt: NOW.toISOString(), shared: false };
    await expect(
      setup(shared).service.update(ID, change, user, ability(), NOW),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const manager = setup(shared);
    await manager.service.update(
      ID,
      change,
      user,
      ability('reports.manage'),
      NOW,
    );
    expect(manager.audits.map((a) => a.action)).toEqual([
      'SAVED_REPORT_UNSHARED',
    ]);
  });

  it('writes the changed fields and a share row (AC-30)', async () => {
    const { service, audits } = setup();
    await service.update(
      ID,
      { lastUpdatedAt: NOW.toISOString(), name: 'Renamed', shared: true },
      user,
      ability(),
      NOW,
    );
    expect(audits.map((a) => a.action)).toEqual([
      'SAVED_REPORT_UPDATED',
      'SAVED_REPORT_SHARED',
    ]);
    expect(audits[0].changes.map((c) => c.field)).toContain('name');
  });

  it('writes nothing when a save changes nothing, even if the database kept the keys in another order', async () => {
    const stored = row({
      filters: { b: '2', a: '1' },
      sort: { dir: 'asc', column: 'plate' } as unknown as SavedReport['sort'],
    });
    const { service, audits, savedReport } = setup(stored);
    await service.update(
      ID,
      {
        lastUpdatedAt: NOW.toISOString(),
        sort: { column: 'plate', dir: 'asc' },
      },
      user,
      ability(),
      NOW,
    );
    expect(audits).toEqual([]);
    expect(savedReport.updateMany).not.toHaveBeenCalled();
  });

  it('answers STALE when someone saved first (AC-28)', async () => {
    const { service } = setup(row(), { count: 0 });
    expect(
      await code(
        service.update(
          ID,
          { lastUpdatedAt: NOW.toISOString(), name: 'Renamed' },
          user,
          ability(),
          NOW,
        ),
      ),
    ).toBe('STALE');
  });

  it('deletes with one SAVED_REPORT_DELETED row (AC-30)', async () => {
    const { service, audits } = setup();
    await service.remove(ID, user, ability(), NOW);
    expect(audits.map((a) => a.action)).toEqual(['SAVED_REPORT_DELETED']);
  });

  it('tells other subscribers once when a report is deleted (AC-38)', async () => {
    const { service, reportSubscription, notify } = setup(row(), {
      subscribers: [
        { id: 's1', userId: OTHER },
        { id: 's2', userId: OTHER },
      ],
    });
    await service.remove(ID, user, ability(), NOW);
    expect(reportSubscription.deleteMany).toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('copies a shared report as a private one (AC-29)', async () => {
    const { service, created } = setup(
      row({ ownerUserId: OTHER, shared: true }),
    );
    await service.copy(ID, undefined, user, ability(), NOW);
    expect(created[0]).toMatchObject({
      name: 'Critical and high overdue (copy)',
      shared: false,
      ownerUserId: ME,
    });
  });

  it('opens without unknown columns and filters, and says so (AC-34)', async () => {
    const { service } = setup(
      row({
        columns: ['plate', 'gone'],
        filters: { priority: 'HIGH', shopId: 'x' },
      }),
    );
    await expect(service.get(ID, ME, ability())).resolves.toMatchObject({
      columns: ['plate'],
      filters: { priority: 'HIGH' },
      ignored: { columns: ['gone'], filters: ['shopId'] },
    });
  });

  it('leaves out reports the caller cannot run (AC-31)', async () => {
    const { service } = setup(row({ reportKey: 'repair-costs' }));
    await expect(service.list(undefined, ME, ability())).resolves.toEqual([]);
  });
});
