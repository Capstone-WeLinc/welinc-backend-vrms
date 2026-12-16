import { NotFoundException, ValidationPipe } from '@nestjs/common';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../../auth/permissions/catalog';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { PrismaService } from '../../../shared/prisma.service';
import type { AttachmentsService } from '../../attachments/attachments.service';
import { encodeCursor } from '../../vrms/audit-events';
import type { ReferralPhotoWorker } from './referral-photos.worker';
import { ReferralListQueryDto } from './referrals.controller';
import { findingText, outOfRange, ReferralsService } from './referrals.service';

const chief = defaultAbility({
  sub: 'c',
  roles: [{ role: 'CHIEF_MECHANIC', system: 'VRMS' }] as never,
});
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const LINKS = { url: 'https://blob/file', thumbnailUrl: 'https://blob/thumb' };
const attachments = {
  referralPhotoLinks: jest.fn(() => Promise.resolve(LINKS)),
  findVisibleTicket: jest.fn(() => Promise.resolve({ id: 't1' })),
};
const copier = { kick: jest.fn() };
const serviceOn = (prisma: unknown) =>
  new ReferralsService(
    prisma as PrismaService,
    attachments as unknown as AttachmentsService,
    copier as unknown as ReferralPhotoWorker,
  );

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
    _count: { photos: 2 },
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
    service: serviceOn(prisma),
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
      photoCount: 2,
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
  const service = serviceOn({ referral: { findMany, groupBy } });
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

// covers: spec 0052 AC-12, AC-14, AC-26 and AC-30 (what the referral and its ticket show)
describe('the VMMS inspection on a referral', () => {
  const limited = buildAbility(
    'c',
    new Set<PermissionKey>(['ticket.view_all', 'integration.respond']),
    ['g1'],
  );
  const ITEM = '11111111-1111-4111-8111-111111111111';
  const photo = (over: object = {}) => ({
    id: 'p1',
    checklistItemId: ITEM,
    fileName: 'pads.jpg',
    state: 'COPIED',
    reason: null,
    storageKey: 'k',
    thumbnailKey: 't',
    mimeType: 'image/jpeg',
    attachment: null,
    ...over,
  });
  const stored = (over: object = {}) => ({
    id: id(1),
    status: 'WAITING',
    receivedAt: new Date('2026-12-16T01:00:00Z'),
    workOrderNumber: 'WO-1',
    source: 'INSPECTION',
    fuelTransactionId: null,
    odometerReading: 10,
    chiefMechanicRemarks: null,
    findings: [
      {
        checklistItemId: ITEM,
        label: 'Brake pads',
        note: null,
        measurement: { label: null, unit: 'mm', value: 2, min: 3, max: null },
      },
      { checklistItemId: ITEM, label: 'Lights', note: null },
    ],
    details: { scheduleTitle: 'PMS', garageId: 'vg1' },
    photosSent: 1,
    photos: [photo()],
    vehicle: { garage: { id: 'g1', name: 'North' }, repairTickets: [] },
    ...over,
  });
  const detail = (over: object = {}, garage: object | null = null) =>
    serviceOn({
      referral: { findUnique: jest.fn().mockResolvedValue(stored(over)) },
      garage: { findUnique: jest.fn().mockResolvedValue(garage) },
    }).detail(id(1), chief);

  it('marks a reading outside its limits, and fills the keys an older row lacks', async () => {
    const view = await detail();
    expect(view.findings[0].measurement).toMatchObject({
      value: 2,
      outOfRange: true,
    });
    expect(view.findings[1]).toMatchObject({
      mechanicNote: null,
      measurement: null,
    });
    expect(
      [
        { min: 3, max: 12, value: 3 },
        { min: 3, max: 12, value: 12.1 },
        { min: null, max: null, value: 0 },
      ].map((m) => outOfRange({ label: null, unit: null, ...m })),
    ).toEqual([false, true, false]);
  });

  it('names the VRMS garage the schedule was at, null when VMMS garage is not linked', async () => {
    const garage = { id: 'g9', name: 'Marikina' };
    expect((await detail({}, garage)).details?.garage).toEqual(garage);
    expect((await detail()).details?.garage).toBeNull();
    expect((await detail({ details: null })).details).toBeNull();
  });

  it('links only copied photos still on the ticket, and says how many were cut', async () => {
    const view = await detail({
      photosSent: 27,
      photos: [
        photo(),
        photo({ id: 'p2', state: 'PENDING', storageKey: null }),
        photo({ id: 'p3', attachment: { deletedAt: new Date() } }),
      ],
    });
    expect(view.photos).toEqual([
      expect.objectContaining({ id: 'p1', removed: false, ...LINKS }),
      expect.objectContaining({ id: 'p2', state: 'PENDING', url: null }),
      expect.objectContaining({ id: 'p3', removed: true, url: null }),
    ]);
    expect(view.photosCut).toEqual({ kept: 3, sent: 27 });
    expect((await detail()).photosCut).toBeNull();
  });

  it('gives the ticket the same inspection without the decision, and 404 to who cannot see it', async () => {
    const findMany = jest.fn().mockResolvedValue([stored()]);
    const service = serviceOn({
      referral: { findMany },
      garage: { findUnique: jest.fn().mockResolvedValue(null) },
    });
    const { items } = await service.forTicket('t1', chief);
    expect(items[0]).toMatchObject({ workOrderNumber: 'WO-1' });
    for (const key of ['status', 'rejectionReason', 'decidedByName']) {
      expect(items[0]).not.toHaveProperty(key);
    }
    findMany.mockClear();
    attachments.findVisibleTicket.mockRejectedValueOnce(
      new NotFoundException(),
    );
    await expect(service.forTicket('t1', chief)).rejects.toThrow(
      NotFoundException,
    );
    expect(findMany).not.toHaveBeenCalled();
  });

  it('retries the failed and skipped photos only, with a fresh window', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 2 });
    const now = new Date('2026-12-16T05:00:00Z');
    const retry = (garageId: string) =>
      serviceOn({
        referral: {
          findUnique: jest.fn().mockResolvedValue({ vehicle: { garageId } }),
        },
        referralPhoto: {
          updateMany,
          findMany: jest.fn().mockResolvedValue([photo({ state: 'PENDING' })]),
        },
      }).retryPhotos(id(1), limited, now);
    const answer = await retry('g1');
    expect(answer.photos[0].state).toBe('PENDING');
    expect(updateMany).toHaveBeenCalledWith({
      where: { referralId: id(1), state: { in: ['FAILED', 'SKIPPED'] } },
      data: expect.objectContaining<Record<string, unknown>>({
        state: 'PENDING',
        attempts: 0,
        firstAttemptAt: null,
        nextAttemptAt: now,
      }),
    });
    expect(copier.kick).toHaveBeenCalledWith(id(1));
    await expect(retry('g2')).rejects.toThrow(NotFoundException);
  });
});
