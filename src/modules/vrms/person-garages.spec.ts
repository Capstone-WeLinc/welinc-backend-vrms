import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { AuthUser } from '../../auth/account-check';
import { FakePermissions } from '../../auth/permissions/permissions.fake';
import type { PermissionsService } from '../../auth/permissions/permissions.service';
import { SystemType } from '../../auth/roles';
import type { PrismaService } from '../../shared/prisma.service';
import { AUDIT_CATEGORY } from './audit-events';
import { PeopleCopy } from './directory/people-copy';
import { SetPersonGaragesDto } from './dto/set-person-garages.dto';

// covers: spec 0046 AC-7, AC-10 (PUT /vrms/people/:authUserId/garages rules, audit row and live signal)

const caller: AuthUser = {
  sub: '00000000-0000-4000-8000-0000000000a1',
  email: 'admin@welinc.com',
  name: 'Suite Admin',
  system: SystemType.VRMS,
  roles: [{ role: 'ADMIN', system: SystemType.VRMS }],
};

const targetId = '00000000-0000-4000-8000-0000000000c1';
const marikina = {
  id: '00000000-0000-4000-8000-000000000011',
  name: 'Marikina',
};
const pulilan = {
  id: '00000000-0000-4000-8000-000000000012',
  name: 'Pulilan',
};
const staRosa = {
  id: '00000000-0000-4000-8000-000000000013',
  name: 'Sta. Rosa',
};
const retiredGarage = {
  id: '00000000-0000-4000-8000-000000000019',
  name: 'Old Depot',
};

function setup(
  current: { id: string; name: string }[] | null,
  activeFound: { id: string; name: string }[] = [],
) {
  const tx = {
    vrmsPerson: {
      findUnique: jest.fn().mockResolvedValue(
        current === null
          ? null
          : {
              authUserId: targetId,
              name: 'Lead One',
              personGarages: current.map((garage) => ({ garage })),
            },
      ),
    },
    garage: {
      findMany: jest.fn().mockResolvedValue(activeFound),
    },
    personGarage: {
      deleteMany: jest.fn().mockResolvedValue({ count: current?.length ?? 0 }),
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    auditLog: {
      create: jest.fn().mockResolvedValue({}),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
  const prisma = {
    $transaction: jest.fn((run: (client: typeof tx) => Promise<unknown>) =>
      run(tx),
    ),
  };
  const service = new PeopleCopy(
    prisma as unknown as PrismaService,
    new FakePermissions() as unknown as PermissionsService,
  );
  return { prisma, tx, service };
}

describe('PeopleCopy.setGarages (spec 0046, AC-7, AC-10)', () => {
  it('has the same audit category as MECHANIC_GARAGE_CHANGED', () => {
    expect(AUDIT_CATEGORY.PERSON_GARAGES_CHANGED).toBe(
      AUDIT_CATEGORY.MECHANIC_GARAGE_CHANGED,
    );
  });

  it('refuses changing the caller own account with 403', async () => {
    const { prisma, service } = setup([marikina]);

    await expect(
      service.setGarages(caller.sub, [marikina.id], caller),
    ).rejects.toThrow(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown person', async () => {
    const { tx, service } = setup(null);

    await expect(
      service.setGarages(targetId, [marikina.id], caller),
    ).rejects.toThrow(NotFoundException);
    expect(tx.personGarage.deleteMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it('refuses a newly added garage that is unknown or inactive with 400', async () => {
    const { tx, service } = setup([marikina], []);

    await expect(
      service.setGarages(targetId, [marikina.id, retiredGarage.id], caller),
    ).rejects.toThrow(BadRequestException);
    expect(tx.garage.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: [retiredGarage.id] },
        isActive: true,
        deletedAt: null,
      },
      select: { id: true, name: true },
    });
    expect(tx.personGarage.deleteMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('lets an already held inactive garage stay while adding an active one', async () => {
    const { tx, service } = setup([retiredGarage], [marikina]);

    await expect(
      service.setGarages(targetId, [retiredGarage.id, marikina.id], caller),
    ).resolves.toEqual({
      garages: [marikina, retiredGarage],
    });
    expect(tx.garage.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: [marikina.id] },
        isActive: true,
        deletedAt: null,
      },
      select: { id: true, name: true },
    });
    expect(tx.personGarage.createMany).toHaveBeenCalledWith({
      data: [
        { authUserId: targetId, garageId: marikina.id },
        { authUserId: targetId, garageId: retiredGarage.id },
      ],
    });
  });

  it('replaces the rows, writes PERSON_GARAGES_CHANGED with before and after, and sends the permissions live message', async () => {
    const { tx, service } = setup([marikina], [staRosa, pulilan]);

    const res = await service.setGarages(
      targetId,
      [staRosa.id, pulilan.id, staRosa.id],
      caller,
    );

    expect(res).toEqual({ garages: [pulilan, staRosa] });
    expect(tx.personGarage.deleteMany).toHaveBeenCalledWith({
      where: { authUserId: targetId },
    });
    expect(tx.personGarage.createMany).toHaveBeenCalledWith({
      data: [
        { authUserId: targetId, garageId: pulilan.id },
        { authUserId: targetId, garageId: staRosa.id },
      ],
    });
    const [[auditCall]] = tx.auditLog.create.mock.calls as [
      [{ data: Record<string, unknown> }],
    ];
    expect(auditCall.data).toMatchObject({
      actorUserId: caller.sub,
      actorEmail: caller.email,
      action: 'PERSON_GARAGES_CHANGED',
      changes: [
        { field: 'person', before: 'Lead One', after: 'Lead One' },
        {
          field: 'personGarages',
          before: 'Marikina',
          after: 'Pulilan, Sta. Rosa',
        },
        {
          field: 'personGarageIds',
          before: marikina.id,
          after: `${pulilan.id},${staRosa.id}`,
        },
      ],
      note: null,
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const payload = (tx.$executeRaw.mock.calls[0] as unknown[])[2] as string;
    expect(JSON.parse(payload)).toEqual({
      k: 'perm',
      u: [targetId],
    });
  });

  it('clears every garage when given an empty list and records after: null', async () => {
    const { tx, service } = setup([pulilan, marikina]);

    await expect(service.setGarages(targetId, [], caller)).resolves.toEqual({
      garages: [],
    });
    expect(tx.personGarage.deleteMany).toHaveBeenCalledWith({
      where: { authUserId: targetId },
    });
    expect(tx.personGarage.createMany).not.toHaveBeenCalled();
    const [[auditCall]] = tx.auditLog.create.mock.calls as [
      [{ data: Record<string, unknown> }],
    ];
    expect(auditCall.data).toMatchObject({
      action: 'PERSON_GARAGES_CHANGED',
      changes: [
        { field: 'person', before: 'Lead One', after: 'Lead One' },
        {
          field: 'personGarages',
          before: 'Marikina, Pulilan',
          after: null,
        },
        {
          field: 'personGarageIds',
          before: `${marikina.id},${pulilan.id}`,
          after: null,
        },
      ],
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('writes nothing and signals nothing when the garage set is unchanged', async () => {
    const { tx, service } = setup([pulilan, marikina]);

    await expect(
      service.setGarages(targetId, [marikina.id, pulilan.id], caller),
    ).resolves.toEqual({
      garages: [marikina, pulilan],
    });
    expect(tx.personGarage.deleteMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('SetPersonGaragesDto', () => {
  it('accepts an empty list and valid uuids, and rejects non-uuid entries', async () => {
    const empty = plainToInstance(SetPersonGaragesDto, { garageIds: [] });
    expect(await validate(empty)).toHaveLength(0);

    const valid = plainToInstance(SetPersonGaragesDto, {
      garageIds: [marikina.id, pulilan.id],
    });
    expect(await validate(valid)).toHaveLength(0);

    const invalid = plainToInstance(SetPersonGaragesDto, {
      garageIds: ['not-a-uuid'],
    });
    expect((await validate(invalid)).length).toBeGreaterThan(0);
  });
});
