import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { PrismaService } from '../../../shared/prisma.service';
import { encodeCursor } from '../../vrms/audit-events';
import { findingText, ReferralsService } from './referrals.service';

const chief = defaultAbility({
  sub: 'c',
  roles: [{ role: 'CHIEF_MECHANIC', system: 'VRMS' }] as never,
});
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function row(n: number, findings: unknown[]) {
  return {
    id: id(n),
    receivedAt: new Date(Date.UTC(2026, 11, 10, 8, 0, n)),
    vehiclePlate: `ABC ${n}`,
    workOrderNumber: 'WO-1',
    source: 'INSPECTION',
    findings,
    status: 'WAITING',
    repairTicket: null,
    vehicle: {
      make: 'Isuzu',
      model: 'NQR',
      garage: { id: 'g1', name: 'North' },
    },
  };
}

function setup(rows: unknown[]) {
  const prisma = {
    referral: {
      findMany: jest.fn().mockResolvedValue(rows),
      count: jest.fn().mockResolvedValue(rows.length),
    },
  };
  return {
    prisma,
    service: new ReferralsService(prisma as unknown as PrismaService),
  };
}

describe('ReferralsService.list triage rows', () => {
  it('carries make and model, the first finding, the count, the garage and the received time', async () => {
    const { service } = setup([
      row(2, [
        { checklistItemId: 'a', label: 'Brakes', note: 'Pads worn' },
        { checklistItemId: 'b', label: 'Lights', note: null },
      ]),
    ]);
    const res = await service.list({}, chief);
    expect(res.items[0]).toMatchObject({
      id: id(2),
      receivedAt: '2026-12-10T08:00:02.000Z',
      vehicle: { make: 'Isuzu', model: 'NQR' },
      firstFinding: 'Brakes: Pads worn',
      findingsCount: 2,
      topSeverity: null,
      garage: { id: 'g1', name: 'North' },
    });
    expect(res.nextCursor).toBeNull();
  });

  it('gives a next cursor from the last row of a full page, and reads after it', async () => {
    const { prisma, service } = setup([row(3, []), row(2, []), row(1, [])]);
    const res = await service.list({ limit: 2 }, chief);
    expect(res.items).toHaveLength(2);
    expect(res.nextCursor).toBe(
      encodeCursor({ createdAt: row(2, []).receivedAt, id: id(2) }),
    );

    await service.list({ limit: 2, cursor: res.nextCursor! }, chief);
    const where = (
      prisma.referral.findMany.mock.calls[1] as [{ where: { OR: unknown } }]
    )[0].where;
    expect(where.OR).toEqual([
      { receivedAt: { lt: row(2, []).receivedAt } },
      { receivedAt: row(2, []).receivedAt, id: { lt: id(2) } },
    ]);
  });
});

describe('findingText', () => {
  it('reads the label alone without a note, and null with no finding', () => {
    expect(
      findingText({ checklistItemId: 'a', label: 'Tyres', note: null }),
    ).toBe('Tyres');
    expect(findingText(undefined)).toBeNull();
  });
});
