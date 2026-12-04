import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import type { PrismaService } from '../../shared/prisma.service';
import type { SettingsService } from '../../settings/settings.service';
import { ReportLandingService } from './report-landing.service';
import { ReportsService } from './reports.service';

const ME = '11111111-1111-4111-8111-111111111111';
const ability = (...keys: PermissionKey[]) => buildAbility(ME, new Set(keys));

function setup(favorites: string[] = [], audits: unknown[] = []) {
  const prisma = {
    reportFavorite: {
      findMany: jest.fn(() =>
        Promise.resolve(favorites.map((reportKey) => ({ reportKey }))),
      ),
      createMany: jest.fn(() => Promise.resolve({ count: 1 })),
      deleteMany: jest.fn(() => Promise.resolve({ count: 1 })),
    },
    auditLog: { findMany: jest.fn(() => Promise.resolve(audits)) },
  };
  const service = prisma as unknown as PrismaService;
  const landing = new ReportLandingService(
    service,
    new ReportsService(service, {} as SettingsService),
  );
  return { landing, prisma };
}

const audit = (facts: Record<string, string | null>) => ({
  id: 'a1',
  createdAt: new Date('2026-12-05T01:00:00Z'),
  changes: Object.entries(facts).map(([field, after]) => ({
    field,
    before: null,
    after,
  })),
});

describe('ReportLandingService (spec 0041, AC-44 and AC-45)', () => {
  it('leaves out starred reports the caller cannot run', async () => {
    const { landing } = setup(['overdue-tickets', 'repair-costs', 'gone']);
    await expect(
      landing.favorites(ME, ability('reports.view')),
    ).resolves.toEqual(['overdue-tickets']);
  });

  it('stars only a report the caller can run', async () => {
    const { landing, prisma } = setup();
    const view = ability('reports.view');
    await expect(landing.star('nope', ME, view)).rejects.toThrow(
      NotFoundException,
    );
    await expect(landing.star('repair-costs', ME, view)).rejects.toThrow(
      ForbiddenException,
    );
    expect(prisma.reportFavorite.createMany).not.toHaveBeenCalled();
    await landing.star('overdue-tickets', ME, view);
    expect(prisma.reportFavorite.createMany).toHaveBeenCalledWith({
      data: [{ userId: ME, reportKey: 'overdue-tickets' }],
      skipDuplicates: true,
    });
  });

  it('unstars a lost report, but not an unknown one', async () => {
    const { landing, prisma } = setup();
    await landing.unstar('repair-costs', ME);
    expect(prisma.reportFavorite.deleteMany).toHaveBeenCalledWith({
      where: { userId: ME, reportKey: 'repair-costs' },
    });
    await expect(landing.unstar('nope', ME)).rejects.toThrow(NotFoundException);
  });

  it('reads only the caller’s export rows, newest ten', async () => {
    const { landing, prisma } = setup(
      [],
      [
        audit({
          report: 'overdue-tickets',
          format: 'pdf',
          rows: '4',
          outcome: 'ok',
          query: 'cols=plate',
        }),
      ],
    );
    const list = await landing.recentExports(
      ME,
      ability('reports.view', 'reports.export'),
    );
    expect(list).toEqual([
      {
        id: 'a1',
        reportKey: 'overdue-tickets',
        title: 'Overdue tickets',
        format: 'pdf',
        rows: 4,
        outcome: 'ok',
        createdAt: '2026-12-05T01:00:00.000Z',
        query: 'cols=plate',
      },
    ]);
    expect(prisma.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { actorUserId: ME, action: 'REPORT_EXPORTED' },
        take: 10,
      }),
    );
  });

  it('offers no rerun without reports.export or for a report now out of reach', async () => {
    const rows = [
      audit({ report: 'overdue-tickets', query: 'cols=plate', rows: null }),
      audit({ report: 'repair-costs', query: 'cols=total' }),
    ];
    const { landing } = setup([], rows);
    const noExport = await landing.recentExports(ME, ability('reports.view'));
    expect(noExport.map((e) => e.query)).toEqual([null, null]);
    const noCosts = await landing.recentExports(
      ME,
      ability('reports.view', 'reports.export'),
    );
    expect(noCosts.map((e) => e.query)).toEqual(['cols=plate', null]);
    expect(noCosts[0].rows).toBeNull();
  });
});
