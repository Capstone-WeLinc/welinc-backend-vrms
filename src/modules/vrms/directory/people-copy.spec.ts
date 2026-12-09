import { defaultKeys } from '../../../auth/permissions/permissions.fake';
import type { PermissionsService } from '../../../auth/permissions/permissions.service';
import type { PrismaService } from '../../../shared/prisma.service';
import type { DirectoryUser } from './auth-directory.client';
import {
  PeopleCopy,
  applyPerson,
  isLimitedPerson,
  sweepPeople,
  toTeamPerson,
} from './people-copy';

// covers: suite spec 0014 task 13a (the Users page copy: who gets a row, erasure, the sweep, the
// list shape)

const person = (fields: Partial<DirectoryUser> = {}): DirectoryUser => ({
  id: '00000000-0000-4000-8000-000000001201',
  name: 'Ramon Villanueva',
  email: 'Vrms.Chief@Welinc.com',
  phone: null,
  picture: '/uploads/profile/abc.webp',
  isActive: true,
  deleted: false,
  erased: false,
  roles: ['CHIEF_MECHANIC'],
  temporaryRoles: [],
  updatedAt: '2026-11-13T00:00:00.000Z',
  ...fields,
});

function fakeTx() {
  return {
    $executeRaw: jest.fn(() => Promise.resolve(1)),
    vrmsPerson: {
      findUnique: jest.fn(
        (): Promise<{ roles: string[]; temporaryRoles: string[] } | null> =>
          Promise.resolve(null),
      ),
      upsert: jest.fn(() => Promise.resolve({})),
      deleteMany: jest.fn(() => Promise.resolve({ count: 2 })),
    },
  };
}

describe('applyPerson', () => {
  it('writes a VRMS person with a lowercased email and their picture', async () => {
    const tx = fakeTx();
    await applyPerson(tx as never, person());
    expect(tx.vrmsPerson.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { authUserId: person().id },
        update: expect.objectContaining({
          email: 'vrms.chief@welinc.com',
          picture: '/uploads/profile/abc.webp',
          roles: ['CHIEF_MECHANIC'],
          temporaryRoles: [],
          isActive: true,
          deleted: false,
        }) as unknown,
      }),
    );
    expect(tx.vrmsPerson.deleteMany).not.toHaveBeenCalled();
  });

  it('keeps a deleted person in the grace period, marked deleted', async () => {
    const tx = fakeTx();
    await applyPerson(tx as never, person({ deleted: true, isActive: false }));
    expect(tx.vrmsPerson.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          deleted: true,
          isActive: false,
        }) as unknown,
      }),
    );
  });

  it('keeps a temporary grant, and only the roles it covers as temporary', async () => {
    const tx = fakeTx();
    await applyPerson(
      tx as never,
      person({
        roles: ['MECHANIC', 'ADMIN'],
        temporaryRoles: ['ADMIN', 'VMMS_ONLY'],
      }),
    );
    expect(tx.vrmsPerson.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          temporaryRoles: ['ADMIN'],
        }) as unknown,
      }),
    );
  });

  it('reads a missing temporaryRoles (an older welinc-auth) as none', async () => {
    const tx = fakeTx();
    await applyPerson(tx as never, person({ temporaryRoles: undefined }));
    expect(tx.vrmsPerson.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ temporaryRoles: [] }) as unknown,
      }),
    );
  });

  it.each([
    ['erased', { erased: true }],
    ['without a VRMS role', { roles: [] }],
  ])('removes the row of a person %s', async (_label, fields) => {
    const tx = fakeTx();
    await applyPerson(tx as never, person(fields));
    expect(tx.vrmsPerson.deleteMany).toHaveBeenCalledWith({
      where: { authUserId: person().id },
    });
    expect(tx.vrmsPerson.upsert).not.toHaveBeenCalled();
  });

  // covers: spec 0031 AC-16 (a role change in the directory reaches that person's tabs)
  it('signals the person when their roles change, with the token flag', async () => {
    const tx = fakeTx();
    tx.vrmsPerson.findUnique.mockResolvedValueOnce({
      roles: ['MECHANIC'],
      temporaryRoles: [],
    });
    await applyPerson(tx as never, person());
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const payload = (tx.$executeRaw.mock.calls[0] as unknown[])[2] as string;
    expect(JSON.parse(payload)).toEqual({
      k: 'perm',
      u: [person().id],
      r: true,
    });
  });

  it('signals a temporary role change too', async () => {
    const tx = fakeTx();
    tx.vrmsPerson.findUnique.mockResolvedValueOnce({
      roles: ['CHIEF_MECHANIC'],
      temporaryRoles: ['CHIEF_MECHANIC'],
    });
    await applyPerson(tx as never, person());
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the roles are the same, in any order, or the person is new', async () => {
    const same = fakeTx();
    same.vrmsPerson.findUnique.mockResolvedValueOnce({
      roles: ['MECHANIC', 'CHIEF_MECHANIC'],
      temporaryRoles: [],
    });
    await applyPerson(
      same as never,
      person({ roles: ['CHIEF_MECHANIC', 'MECHANIC'] }),
    );
    const fresh = fakeTx();
    await applyPerson(fresh as never, person());
    expect(same.$executeRaw).not.toHaveBeenCalled();
    expect(fresh.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('sweepPeople', () => {
  it('removes everyone the full read did not see', async () => {
    const tx = fakeTx();
    await expect(sweepPeople(tx as never, new Set(['a', 'b']))).resolves.toBe(
      2,
    );
    expect(tx.vrmsPerson.deleteMany).toHaveBeenCalledWith({
      where: { authUserId: { notIn: ['a', 'b'] } },
    });
  });
});

describe('toTeamPerson', () => {
  it('answers the id, roles, limited flag and garages shape the Users page reads', () => {
    expect(
      toTeamPerson({
        authUserId: 'u1',
        name: 'Crew One',
        email: 'crew.one@welinc.com',
        picture: null,
        roles: ['MECHANIC'],
        temporaryRoles: [],
        isActive: true,
        deleted: false,
      }),
    ).toEqual({
      id: 'u1',
      name: 'Crew One',
      email: 'crew.one@welinc.com',
      picture: null,
      roles: [{ role: 'MECHANIC', system: 'VRMS' }],
      temporaryRoles: [],
      isActive: true,
      deleted: false,
      limited: false,
      garages: [],
    });
  });
});

describe('PeopleCopy.list and isLimitedPerson (spec 0046, AC-8, AC-26)', () => {
  const marikina = { id: 'g1', name: 'Marikina' };
  const pulilan = { id: 'g2', name: 'Pulilan' };

  function fakePerms(synced: boolean) {
    return {
      hasSynced: (key: string) => (key === 'garages.all' ? synced : true),
      keysFor: (roles: readonly string[]) => {
        if (roles.includes('C_PARTS_CLERK')) {
          return new Set(['ticket.view', 'ticket.view_all'] as const);
        }
        return defaultKeys(roles);
      },
    } as unknown as PermissionsService;
  }

  it('marks nobody limited before garages.all has synced (AC-26)', () => {
    const perms = fakePerms(false);
    expect(isLimitedPerson(['ADMIN'], perms)).toBe(false);
    expect(isLimitedPerson(['CHIEF_MECHANIC'], perms)).toBe(false);
    expect(isLimitedPerson(['C_PARTS_CLERK'], perms)).toBe(false);
    expect(isLimitedPerson(['MECHANIC'], perms)).toBe(false);
  });

  it('marks holders of ticket.view_all without garages.all limited once synced, and includes their garages', async () => {
    const prisma = {
      vrmsPerson: {
        findMany: jest.fn().mockResolvedValue([
          {
            authUserId: 'u-admin',
            name: 'Admin Account',
            email: 'admin@welinc.com',
            picture: null,
            roles: ['ADMIN'],
            temporaryRoles: [],
            isActive: true,
            deleted: false,
            personGarages: [],
          },
          {
            authUserId: 'u-chief',
            name: 'Chief Account',
            email: 'chief@welinc.com',
            picture: null,
            roles: ['CHIEF_MECHANIC'],
            temporaryRoles: [],
            isActive: true,
            deleted: false,
            personGarages: [{ garage: marikina }, { garage: pulilan }],
          },
          {
            authUserId: 'u-clerk',
            name: 'Clerk Account',
            email: 'clerk@welinc.com',
            picture: null,
            roles: ['C_PARTS_CLERK'],
            temporaryRoles: [],
            isActive: true,
            deleted: false,
            personGarages: [],
          },
          {
            authUserId: 'u-mech',
            name: 'Mechanic Account',
            email: 'mech@welinc.com',
            picture: null,
            roles: ['MECHANIC'],
            temporaryRoles: [],
            isActive: true,
            deleted: false,
            personGarages: [],
          },
        ]),
      },
    };
    const copy = new PeopleCopy(
      prisma as unknown as PrismaService,
      fakePerms(true),
    );

    const list = await copy.list();
    expect(
      list.map((p) => ({ id: p.id, limited: p.limited, garages: p.garages })),
    ).toEqual([
      { id: 'u-admin', limited: false, garages: [] },
      { id: 'u-chief', limited: true, garages: [marikina, pulilan] },
      { id: 'u-clerk', limited: true, garages: [] },
      { id: 'u-mech', limited: false, garages: [] },
    ]);
  });
});
