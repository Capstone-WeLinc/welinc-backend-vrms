import type { HttpException } from '@nestjs/common';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../../auth/permissions/catalog';
import type { PrismaService } from '../../../shared/prisma.service';
import { OutsideShopsService } from '../../integrations/fleet/outside-shops.service';
import { FakeFleet } from '../../integrations/fleet/vmms-fleet.fake';
import { OutsideShopsDirectoryService } from './outside-shops-directory.service';

// covers: spec 0038, 0001 AC-9, AC-10 (who sees spend), AC-11, AC-12

const keys = (...k: PermissionKey[]) => buildAbility('u1', new Set(k));
const CHIEF = keys(
  'ticket.view_all',
  'ticket.outsource',
  'ticket.outsource.costs',
);
const NO_MONEY = keys('ticket.view_all', 'ticket.outsource');

function setup(shops: { id: string; name: string; phone?: string }[] | 'down') {
  const sent = new Date(Date.now() - 86_400_000);
  const jobs = [
    {
      vmmsProviderId: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a77',
      shopName: 'Pampanga Truck Care',
      state: 'CLOSED',
      sentAt: sent,
      expectedAt: sent,
      returnedAt: sent,
      finalCost: '8000.00',
      returnedCount: 0,
    },
    {
      vmmsProviderId: 'a0000000-0000-4000-8000-0000000000ff',
      shopName: 'Gone Motors',
      state: 'CLOSED',
      sentAt: sent,
      expectedAt: sent,
      returnedAt: sent,
      finalCost: '500.00',
      returnedCount: 0,
    },
  ];
  const prisma = {
    outsourcedJob: { findMany: jest.fn(() => Promise.resolve(jobs)) },
  } as unknown as PrismaService;
  const fleet = new FakeFleet();
  if (shops === 'down') fleet.shops = 'unavailable';
  else fleet.shops = shops;
  return new OutsideShopsDirectoryService(
    prisma,
    new OutsideShopsService(fleet.asClient()),
  );
}

describe('OutsideShopsDirectoryService.list', () => {
  const listed = [
    {
      id: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a77',
      name: 'Pampanga Truck Care',
      phone: '+63 45 123 4567',
    },
  ];

  it("lists VMMS's shops, then shops with jobs VMMS no longer lists (AC-9), with contact when VMMS gives it (AC-11)", async () => {
    const res = await setup(listed).list(undefined, CHIEF);
    expect(res.period).toBe('quarter');
    expect(res.shops.map((s) => [s.name, s.listed])).toEqual([
      ['Pampanga Truck Care', true],
      ['Gone Motors', false],
    ]);
    expect(res.shops[0].contact).toEqual({
      contactPerson: null,
      phone: '+63 45 123 4567',
      address: null,
    });
    expect(res.shops[0].spend).toBe(8000);
  });

  it('hides spend without a money key', async () => {
    const res = await setup(listed).list('all', NO_MONEY);
    expect(res.shops.every((s) => s.spend === null)).toBe(true);
  });

  it('still shows the shops from their jobs while VMMS is down', async () => {
    const res = await setup('down').list('all', CHIEF);
    expect(res.vmmsReached).toBe(false);
    expect(res.stale).toBe(true);
    expect(res.shops).toHaveLength(2);
  });

  it('answers 403 without ticket.view_all and 400 for an unknown period', async () => {
    const service = setup(listed);
    const denied = await service
      .list('all', keys('ticket.outsource'))
      .catch((e: HttpException) => e);
    expect((denied as HttpException).getStatus()).toBe(403);
    const bad = await service
      .list('week', CHIEF)
      .catch((e: HttpException) => e);
    expect((bad as HttpException).getStatus()).toBe(400);
  });
});

// Spec 0046, Coverage and AC-12: a limited Chief's figures and jobs count only the tickets they
// may read, narrowed to the picked garage
describe('OutsideShopsDirectoryService garages', () => {
  const limited = buildAbility(
    'u1',
    new Set<PermissionKey>([
      'ticket.view',
      'ticket.view_all',
      'ticket.outsource',
    ]),
    ['g1'],
  );

  function scoped() {
    const findMany = jest.fn(() => Promise.resolve([]));
    const prisma = {
      outsourcedJob: { findMany },
    } as unknown as PrismaService;
    const fleet = new FakeFleet();
    fleet.shops = [];
    const service = new OutsideShopsDirectoryService(
      prisma,
      new OutsideShopsService(fleet.asClient()),
    );
    const ticketsWhere = () =>
      JSON.stringify(
        (findMany.mock.calls[0] as unknown as [{ where: unknown }])[0].where,
      );
    return { service, ticketsWhere };
  }

  it('limits the directory figures to the caller’s garages', async () => {
    const { service, ticketsWhere } = scoped();
    await service.list('all', limited);
    expect(ticketsWhere()).toContain('"g1"');
  });

  it('gives no jobs for a picked garage the caller does not have', async () => {
    const { service, ticketsWhere } = scoped();
    await service.jobs(
      '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a77',
      undefined,
      undefined,
      limited,
      'g2',
    );
    expect(ticketsWhere()).toContain('{"garageId":{"in":[]}}');
  });
});
