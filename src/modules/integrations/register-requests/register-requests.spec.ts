import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { Prisma } from '@prisma/client';
import { normalizePlate, registerRequestPayload } from './register-requests';
import { RegisterRequestsService } from './register-requests.service';

// covers: spec 0029 AC-32 (child 0005): the register request payload and its guards

const NOW = new Date('2026-12-03T02:00:00.000Z');
const user = {
  sub: '5f0c2a1e-7b3d-4c8e-9a6f-2d1b0e9c8a7f',
  email: 'chief@welinc.com',
  name: 'Ramon Dizon',
  roles: [],
  system: 'VRMS',
};

describe('register request payload', () => {
  it('normalizes the plate to one spelling', () => {
    expect(normalizePlate('  nbx   4821 ')).toBe('NBX 4821');
  });

  it('carries what VMMS needs, leaving out an empty garage and note', () => {
    const full = registerRequestPayload({
      requestId: 'r1',
      plateNumber: 'NBX 4821',
      model: 'Isuzu NQR',
      vmmsGarageId: 'g-vmms',
      note: 'New unit from Batangas',
      requestedByName: 'Ramon Dizon',
      occurredAt: NOW,
    });
    expect(full).toEqual({
      requestId: 'r1',
      plateNumber: 'NBX 4821',
      model: 'Isuzu NQR',
      vmmsGarageId: 'g-vmms',
      note: 'New unit from Batangas',
      requestedByName: 'Ramon Dizon',
      occurredAt: '2026-12-03T02:00:00.000Z',
    });
    const bare = registerRequestPayload({
      requestId: 'r1',
      plateNumber: 'NBX 4821',
      model: 'Isuzu NQR',
      vmmsGarageId: null,
      note: null,
      requestedByName: 'Ramon Dizon',
      occurredAt: NOW,
    });
    expect(bare).not.toHaveProperty('vmmsGarageId');
    expect(bare).not.toHaveProperty('note');
  });
});

function fakePrisma(over: { vehicle?: unknown; createError?: Error } = {}) {
  const deliveries: { data: Record<string, unknown> }[] = [];
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    registerRequest: {
      create: over.createError
        ? jest.fn().mockRejectedValue(over.createError)
        : jest.fn().mockResolvedValue({ id: 'req-1' }),
    },
    delivery: {
      create: jest.fn((args: { data: Record<string, unknown> }) => {
        deliveries.push(args);
        return Promise.resolve({});
      }),
    },
  };
  const prisma = {
    vehicle: { findFirst: jest.fn().mockResolvedValue(over.vehicle ?? null) },
    garage: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'g1', vmmsGarageId: 'g-vmms' }),
    },
    registerRequest: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  return { prisma, deliveries };
}

describe('RegisterRequestsService.create', () => {
  const dto = { plateNumber: 'nbx 4821', model: 'Isuzu NQR', garageId: 'g1' };

  it('stores the request and queues REGISTER_REQUEST to VMMS in one transaction', async () => {
    const { prisma, deliveries } = fakePrisma();
    const service = new RegisterRequestsService(prisma as never);
    await service.create(dto, user, defaultAbility(user), NOW);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].data).toMatchObject({
      target: 'VMMS',
      kind: 'REGISTER_REQUEST',
      registerRequestId: 'req-1',
      payload: {
        requestId: 'req-1',
        plateNumber: 'NBX 4821',
        vmmsGarageId: 'g-vmms',
        requestedByName: 'Ramon Dizon',
      },
    });
  });

  it('refuses a plate already in the fleet with 409 VEHICLE_EXISTS', async () => {
    const { prisma } = fakePrisma({ vehicle: { id: 'v1' } });
    const service = new RegisterRequestsService(prisma as never);
    await expect(
      service.create(dto, user, defaultAbility(user), NOW),
    ).rejects.toMatchObject({
      response: { code: 'VEHICLE_EXISTS' },
    });
  });

  it('refuses a second waiting request for the plate with 409 REGISTER_REQUEST_PENDING', async () => {
    const unique = new Prisma.PrismaClientKnownRequestError('unique', {
      code: 'P2002',
      clientVersion: 'test',
    });
    const { prisma, deliveries } = fakePrisma({ createError: unique });
    const service = new RegisterRequestsService(prisma as never);
    await expect(
      service.create(dto, user, defaultAbility(user), NOW),
    ).rejects.toMatchObject({
      response: { code: 'REGISTER_REQUEST_PENDING' },
    });
    expect(deliveries).toHaveLength(0);
  });
});
