import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import { SystemType } from '../roles';
import type { PermissionKey } from './catalog';
import { GarageAccess } from './garage-access.service';
import type { PermissionMatrixService } from './permission-matrix.service';
import { PermissionsController } from './permissions.controller';
import type { PermittedRequest } from './permissions.guard';
import type { PermissionsService } from './permissions.service';

// covers: spec 0046 (GarageAccess.forPerson's four answers, AC-26, and GET /vrms/permissions/me garages)

const keysOf = (...keys: PermissionKey[]): ReadonlySet<PermissionKey> =>
  new Set(keys);

function setup(
  options: {
    synced?: boolean;
    personRows?: { garageId: string }[];
    garages?: { id: string; name: string }[];
    grantedKeys?: ReadonlySet<PermissionKey>;
  } = {},
) {
  const {
    synced = true,
    personRows = [],
    garages = [],
    grantedKeys = keysOf('ticket.view', 'ticket.view_all'),
  } = options;

  const prisma = {
    personGarage: {
      findMany: jest.fn().mockResolvedValue(personRows),
    },
    garage: {
      findMany: jest.fn().mockResolvedValue(garages),
    },
    mechanic: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
  const permissions = {
    hasSynced: jest.fn((key: string) =>
      key === 'garages.all' ? synced : true,
    ),
    keysFor: jest.fn(() => grantedKeys),
    currentVersion: 7,
  };
  const access = new GarageAccess(
    prisma as unknown as PrismaService,
    permissions as unknown as PermissionsService,
  );
  const controller = new PermissionsController(
    permissions as unknown as PermissionsService,
    access,
    {} as PermissionMatrixService,
    new FakeSettings(),
    prisma as unknown as PrismaService,
  );
  return { prisma, permissions, access, controller };
}

describe('GarageAccess.forPerson (spec 0046)', () => {
  it('answers null when garages.all is held, without reading person_garages', async () => {
    const { access, prisma } = setup({
      personRows: [{ garageId: 'g1' }],
    });

    await expect(
      access.forPerson('u1', keysOf('ticket.view_all', 'garages.all')),
    ).resolves.toBeNull();
    expect(prisma.personGarage.findMany).not.toHaveBeenCalled();
  });

  it('answers null before garages.all has synced from welinc-auth (AC-26)', async () => {
    const { access, prisma } = setup({
      synced: false,
      personRows: [{ garageId: 'g1' }],
    });

    await expect(
      access.forPerson('u1', keysOf('ticket.view_all')),
    ).resolves.toBeNull();
    expect(prisma.personGarage.findMany).not.toHaveBeenCalled();
  });

  it('answers [] when ticket.view_all is not held, without reading person_garages', async () => {
    const { access, prisma } = setup({
      personRows: [{ garageId: 'g1' }],
    });

    await expect(
      access.forPerson('u1', keysOf('ticket.view')),
    ).resolves.toEqual([]);
    expect(prisma.personGarage.findMany).not.toHaveBeenCalled();
  });

  it('reads person_garages fresh on every call for a limited person, and rethrows a failed read', async () => {
    const { access, prisma } = setup();
    prisma.personGarage.findMany
      .mockResolvedValueOnce([{ garageId: 'g1' }])
      .mockResolvedValueOnce([{ garageId: 'g1' }, { garageId: 'g2' }])
      .mockRejectedValueOnce(new Error('db unreachable'));

    const limitedKeys = keysOf('ticket.view', 'ticket.view_all');
    await expect(access.forPerson('u1', limitedKeys)).resolves.toEqual(['g1']);
    await expect(access.forPerson('u1', limitedKeys)).resolves.toEqual([
      'g1',
      'g2',
    ]);
    await expect(access.forPerson('u1', limitedKeys)).rejects.toThrow(
      'db unreachable',
    );
    expect(prisma.personGarage.findMany).toHaveBeenCalledTimes(3);
  });
});

describe('GET /vrms/permissions/me garages (spec 0046)', () => {
  const reqFor = (role: string): PermittedRequest =>
    ({
      user: {
        sub: 'u1',
        email: 'user@welinc.com',
        name: 'Member',
        system: SystemType.VRMS,
        roles: [{ role, system: SystemType.VRMS }],
      },
    }) as unknown as PermittedRequest;

  it('returns all: true and every active garage sorted by name when forPerson answers null', async () => {
    const allActive = [
      { id: 'g1', name: 'Marikina' },
      { id: 'g2', name: 'Pulilan' },
    ];
    const { controller, prisma } = setup({
      grantedKeys: keysOf('ticket.view_all', 'garages.all'),
      garages: allActive,
    });

    const res = await controller.me(reqFor('ADMIN'));

    expect(res.garages).toEqual({ all: true, items: allActive });
    expect(prisma.garage.findMany).toHaveBeenCalledWith({
      where: { isActive: true, deletedAt: null },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
  });

  it('returns all: false and only the person active garages sorted by name for a limited person', async () => {
    const activeAssigned = [{ id: 'g1', name: 'Marikina' }];
    const { controller, prisma } = setup({
      grantedKeys: keysOf('ticket.view', 'ticket.view_all'),
      personRows: [{ garageId: 'g-inactive' }, { garageId: 'g1' }],
      garages: activeAssigned,
    });

    const res = await controller.me(reqFor('CHIEF_MECHANIC'));

    expect(res.garages).toEqual({ all: false, items: activeAssigned });
    expect(prisma.garage.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['g-inactive', 'g1'] },
        isActive: true,
        deletedAt: null,
      },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
  });

  it('returns all: false and items: [] without querying garages when forPerson answers []', async () => {
    const { controller, prisma } = setup({
      grantedKeys: keysOf('ticket.view'),
    });

    const res = await controller.me(reqFor('MECHANIC'));

    expect(res.garages).toEqual({ all: false, items: [] });
    expect(prisma.garage.findMany).not.toHaveBeenCalled();
  });
});
