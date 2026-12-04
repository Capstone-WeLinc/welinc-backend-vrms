import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '../../auth/account-check';
import type { PrismaService } from '../../shared/prisma.service';
import type { MechanicRoster } from './mechanic-roster.service';
import { MechanicWorkService } from './mechanic-work.service';

const admin = { sub: 'a1', email: 'ria@welinc.com', roles: [] } as unknown;
const user = admin as AuthUser;

function setup(
  current: { id: string; name: string } | null,
  found: { id: string; name: string } | null,
) {
  const prisma = {
    mechanic: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'm1', name: 'Juan', garage: current }),
      update: jest.fn(),
    },
    garage: { findFirst: jest.fn().mockResolvedValue(found) },
    auditLog: { create: jest.fn() },
    $transaction: jest.fn().mockResolvedValue([]),
  };
  const service = new MechanicWorkService(
    prisma as unknown as PrismaService,
    {} as MechanicRoster,
  );
  return { prisma, service };
}

describe('setGarage (spec 0040, AC-4)', () => {
  const marikina = { id: 'g1', name: 'Marikina' };
  const pulilan = { id: 'g2', name: 'Pulilan' };

  it('moves the mechanic and records the garages before and after', async () => {
    const { prisma, service } = setup(marikina, pulilan);
    await expect(service.setGarage('u1', 'g2', user)).resolves.toEqual({
      garage: pulilan,
    });
    expect(prisma.mechanic.update).toHaveBeenCalledWith({
      where: { id: 'm1' },
      data: { garageId: 'g2' },
    });
    const [[row]] = prisma.auditLog.create.mock.calls as [
      [{ data: Record<string, unknown> }],
    ];
    expect(row.data).toMatchObject({
      action: 'MECHANIC_GARAGE_CHANGED',
      changes: [
        { field: 'mechanic', before: 'Juan', after: 'Juan' },
        { field: 'mechanicGarage', before: 'Marikina', after: 'Pulilan' },
      ],
    });
  });

  it('clears the garage', async () => {
    const { prisma, service } = setup(marikina, null);
    await expect(service.setGarage('u1', null, user)).resolves.toEqual({
      garage: null,
    });
    expect(prisma.garage.findFirst).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('writes nothing for the garage they already have', async () => {
    const { prisma, service } = setup(marikina, marikina);
    await service.setGarage('u1', 'g1', user);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a garage that is gone, and a person with no mechanic row', async () => {
    const gone = setup(null, null);
    await expect(gone.service.setGarage('u1', 'g9', user)).rejects.toThrow(
      BadRequestException,
    );
    const none = setup(null, null);
    none.prisma.mechanic.findUnique.mockResolvedValue(null);
    await expect(none.service.setGarage('u1', null, user)).rejects.toThrow(
      NotFoundException,
    );
  });
});
