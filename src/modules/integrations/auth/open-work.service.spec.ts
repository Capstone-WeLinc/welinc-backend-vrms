import type { PrismaService } from '../../../shared/prisma.service';
import { OpenWorkService } from './open-work.service';

// covers: suite spec 0021 AC-8 (the jobs listed, oldest first), AC-13 (the statuses a release takes)

type FindMany = { where: Record<string, unknown>; orderBy: unknown };

function setup(rows: Record<string, unknown>[]) {
  const prisma = {
    repairTicket: {
      findMany: jest.fn<Promise<unknown>, [FindMany]>().mockResolvedValue(rows),
    },
  };
  return {
    prisma,
    service: new OpenWorkService(prisma as unknown as PrismaService),
  };
}

describe('OpenWorkService.forPerson', () => {
  it('answers each job with number, plate and status, and the total', async () => {
    const { service } = setup([
      {
        id: 't1',
        repairNumber: 'REP-20261120-0002',
        repairStatus: 'ON_HOLD',
        vehicle: { plateNumber: 'NAB 1234' },
      },
      {
        id: 't2',
        repairNumber: 'REP-20261201-0005',
        repairStatus: 'IN_PROGRESS',
        vehicle: { plateNumber: 'CAD 5678' },
      },
    ]);
    await expect(service.forPerson('u1')).resolves.toEqual({
      total: 2,
      jobs: [
        {
          id: 't1',
          number: 'REP-20261120-0002',
          plate: 'NAB 1234',
          status: 'ON_HOLD',
        },
        {
          id: 't2',
          number: 'REP-20261201-0005',
          plate: 'CAD 5678',
          status: 'IN_PROGRESS',
        },
      ],
    });
  });

  it('asks only for the four statuses a release takes, for that person, oldest first', async () => {
    const { service, prisma } = setup([]);
    await service.forPerson('u1');
    const query = prisma.repairTicket.findMany.mock.calls[0][0];
    expect(query.where).toEqual({
      repairStatus: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'ON_HOLD'] },
      assignments: { some: { mechanic: { authUserId: 'u1' } } },
    });
    expect(query.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
  });

  it('answers total 0 for someone VRMS does not know', async () => {
    const { service } = setup([]);
    await expect(service.forPerson('unknown')).resolves.toEqual({
      total: 0,
      jobs: [],
    });
  });
});
