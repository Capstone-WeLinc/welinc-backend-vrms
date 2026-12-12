import { ValidationPipe } from '@nestjs/common';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { PrismaService } from '../../../shared/prisma.service';
import { encodeCursor } from '../../vrms/audit-events';
import { ReferralListQueryDto } from './referrals.controller';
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
      groupBy: jest.fn().mockResolvedValue([]),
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

type Stored = { status: string; garageId: string };
type Where = {
  status?: { in: string[] };
  vehicle?: { garageId: { in: string[] } };
};

/** A Prisma stand in that applies the status and garage filters to `stored`. */
function store(stored: Stored[]) {
  const matching = ({ status, vehicle }: Where) =>
    stored.filter(
      (r) =>
        (!status || status.in.includes(r.status)) &&
        (!vehicle || vehicle.garageId.in.includes(r.garageId)),
    );
  const groupBy = jest.fn(({ where }: { where: Where }) => {
    const rows = matching(where);
    return Promise.resolve(
      [...new Set(rows.map((r) => r.status))].map((status) => ({
        status,
        _count: { _all: rows.filter((r) => r.status === status).length },
      })),
    );
  });
  const findMany = jest.fn(({ where }: { where: Where }) =>
    Promise.resolve(
      matching(where).map((r, n) => ({ ...row(n, []), status: r.status })),
    ),
  );
  const service = new ReferralsService({
    referral: { findMany, groupBy },
  } as unknown as PrismaService);
  return { service, groupBy };
}

describe('ReferralsService.list counts', () => {
  // Spec 0046: a garage list limits only holders of ticket.view_all
  const keys = new Set(['integration.respond', 'ticket.view_all'] as const);
  const limited = buildAbility('c', keys, ['g1']);
  const noGarage = buildAbility('c', keys, []);
  const stored = (): Stored[] => [
    { status: 'WAITING', garageId: 'g1' },
    { status: 'WAITING', garageId: 'g1' },
    { status: 'WAITING', garageId: 'g2' },
    { status: 'OPENED_TICKET', garageId: 'g1' },
    { status: 'ADDED_TO_TICKET', garageId: 'g1' },
    { status: 'ADDED_TO_TICKET', garageId: 'g2' },
    { status: 'REJECTED', garageId: 'g2' },
  ];

  it('counts both accepted statuses as accepted, the same whatever the filter, in one grouped read', async () => {
    for (const status of [
      undefined,
      ['WAITING'],
      ['OPENED_TICKET'],
      ['ADDED_TO_TICKET'],
      ['OPENED_TICKET', 'ADDED_TO_TICKET'],
      ['REJECTED'],
    ] as const) {
      const { service, groupBy } = store(stored());
      const res = await service.list(
        { status: status && [...status], limit: 1 },
        chief,
      );
      expect(res.counts).toEqual({ waiting: 3, accepted: 3, declined: 1 });
      expect(res.waitingCount).toBe(3);
      expect(groupBy).toHaveBeenCalledTimes(1);
    }
  });

  it('lists every status asked for, so each count equals its list', async () => {
    const { service } = store(stored());
    for (const [status, count] of [
      [['WAITING'], 'waiting'],
      [['OPENED_TICKET', 'ADDED_TO_TICKET'], 'accepted'],
      [['REJECTED'], 'declined'],
    ] as const) {
      const res = await service.list({ status: [...status] }, limited);
      expect(res.items).toHaveLength(res.counts[count]);
      for (const item of res.items) expect(status).toContain(item.status);
    }
  });

  it("counts only the caller's garages, narrowed by the picked one", async () => {
    const { service } = store(stored());
    expect((await service.list({}, limited)).counts).toEqual({
      waiting: 2,
      accepted: 2,
      declined: 0,
    });
    expect((await service.list({ garageId: 'g2' }, chief)).counts).toEqual({
      waiting: 1,
      accepted: 1,
      declined: 1,
    });
  });

  it('counts 0 for a garage the caller does not have, for no garages, and with no referrals', async () => {
    const none = { waiting: 0, accepted: 0, declined: 0 };
    const { service } = store(stored());
    expect((await service.list({ garageId: 'g2' }, limited)).counts).toEqual(
      none,
    );
    expect((await service.list({}, noGarage)).counts).toEqual(none);
    const empty = await store([]).service.list({}, chief);
    expect(empty).toEqual({
      items: [],
      nextCursor: null,
      waitingCount: 0,
      counts: none,
    });
  });

  it('moves a referral from waiting to accepted, or to declined, once it is answered', async () => {
    const rows = stored();
    const { service } = store(rows);
    rows[0].status = 'OPENED_TICKET';
    expect((await service.list({}, chief)).counts).toEqual({
      waiting: 2,
      accepted: 4,
      declined: 1,
    });
    rows[1].status = 'REJECTED';
    expect((await service.list({}, chief)).counts).toEqual({
      waiting: 1,
      accepted: 4,
      declined: 2,
    });
  });
});

describe('the referral list status filter', () => {
  // As `main.ts` sets it up
  const pipe = new ValidationPipe({
    forbidNonWhitelisted: true,
    transform: true,
    whitelist: true,
  });
  const read = async (query: object) =>
    (
      (await pipe.transform(query, {
        type: 'query',
        metatype: ReferralListQueryDto,
      })) as ReferralListQueryDto
    ).status;

  it('takes one status as before, or several', async () => {
    expect(await read({})).toBeUndefined();
    expect(await read({ status: 'REJECTED' })).toEqual(['REJECTED']);
    const both = ['OPENED_TICKET', 'ADDED_TO_TICKET'];
    expect(await read({ status: both.join(',') })).toEqual(both);
    expect(await read({ status: both })).toEqual(both);
  });

  it('refuses an unknown or empty status', async () => {
    for (const status of ['ACCEPTED', 'WAITING,junk', '']) {
      await expect(read({ status })).rejects.toThrow('Bad Request');
    }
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
