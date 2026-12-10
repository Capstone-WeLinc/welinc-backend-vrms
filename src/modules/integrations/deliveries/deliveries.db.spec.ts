import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@prisma/client';
import type { PrismaService } from '../../../shared/prisma.service';
import { DeliveriesService } from './deliveries.service';

// covers: spec 0045 AC-18, AC-19, AC-27. Needs a real Postgres with every migration applied:
// set AI_JOBS_DB_URL to a throwaway database. Skipped otherwise.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('deliveries list (spec 0045)', () => {
  let db: PrismaClient;
  let service: DeliveriesService;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const made: string[] = [];
  const ids = {
    garage: '',
    other: '',
    vehicle: '',
    ticket: '',
    otherTicket: '',
    register: randomUUID(),
  };
  const other = { vehicle: '' };

  async function delivery(
    over: Partial<Prisma.DeliveryUncheckedCreateInput> = {},
  ) {
    const id = randomUUID();
    await db.delivery.create({
      data: {
        id,
        target: 'VMMS',
        kind: 'REPAIR_EVENT',
        payload: {},
        // The worker is not running here; a far date keeps any other one off these rows
        nextAttemptAt: new Date('2040-01-01T00:00:00Z'),
        createdAt: new Date(Date.UTC(2032, 0, 1, 0, made.length)),
        ...over,
      },
    });
    made.push(id);
    return id;
  }

  /** The list holds other suites' rows too, so keep this test's own. */
  const mine = async (query: Parameters<DeliveriesService['list']>[0]) => {
    const found: Awaited<ReturnType<DeliveriesService['list']>>['items'] = [];
    let cursor: string | undefined;
    do {
      const page = await service.list({ ...query, limit: 3, cursor });
      found.push(...page.items.filter((i) => made.includes(i.id)));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return found;
  };

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    service = new DeliveriesService(db as unknown as PrismaService);
    ids.garage = (await db.garage.create({ data: { name: `DLV ${tag}` } })).id;
    ids.other = (await db.garage.create({ data: { name: `DLV2 ${tag}` } })).id;
    ids.vehicle = (
      await db.vehicle.create({
        data: { plateNumber: `D ${tag}`, make: 'Isuzu', model: 'Forward' },
      })
    ).id;
    other.vehicle = (
      await db.vehicle.create({
        data: { plateNumber: `E ${tag}`, model: 'Hino 300' },
      })
    ).id;
    for (const [key, garageId, vehicleId] of [
      ['ticket', ids.garage, ids.vehicle],
      ['otherTicket', ids.other, other.vehicle],
    ] as const) {
      ids[key] = (
        await db.repairTicket.create({
          data: {
            repairNumber: `DLV-${key}-${tag}`,
            garageId,
            vehicleId,
            odometer: 1,
          },
        })
      ).id;
    }
    await db.registerRequest.create({
      data: {
        id: ids.register,
        plateNumber: `NEW ${tag}`,
        model: 'Fuso',
        requestedByUserId: randomUUID(),
        requestedByName: 'Test',
      },
    });
  });

  afterAll(async () => {
    await db.delivery.deleteMany({ where: { id: { in: made } } });
    await db.registerRequest.deleteMany({ where: { id: ids.register } });
    await db.repairTicket.deleteMany({
      where: { id: { in: [ids.ticket, ids.otherTicket] } },
    });
    await db.vehicle.deleteMany({
      where: { id: { in: [ids.vehicle, other.vehicle] } },
    });
    await db.garage.deleteMany({
      where: { id: { in: [ids.garage, ids.other] } },
    });
    await db.$disconnect();
  });

  it('orders the sections, marks held rows, names trucks and follows the garage', async () => {
    const sentOld = await delivery({
      status: 'SENT',
      repairTicketId: ids.ticket,
    });
    const failed = await delivery({
      status: 'FAILED',
      repairTicketId: ids.ticket,
    });
    const behind = await delivery({ repairTicketId: ids.ticket });
    const waits = await delivery({
      target: 'BMS',
      repairTicketId: ids.otherTicket,
      waitsForId: behind,
    });
    const waitsOnFailed = await delivery({
      target: 'BMS',
      kind: 'REGISTER_REQUEST',
      registerRequestId: ids.register,
      waitsForId: failed,
    });
    const free = await delivery({
      kind: 'REPAIR_UPDATE',
      target: 'BMS',
      repairTicketId: ids.otherTicket,
    });
    const behindPending = await delivery({
      target: 'BMS',
      repairTicketId: ids.otherTicket,
    });
    const dismissed = await delivery({ status: 'DISMISSED' });

    const all = await mine({});
    expect(all.map((i) => i.id)).toEqual([
      failed,
      behindPending,
      free,
      waitsOnFailed,
      waits,
      behind,
      dismissed,
      sentOld,
    ]);
    const held = Object.fromEntries(all.map((i) => [i.id, i.waitingBehind]));
    expect(held).toEqual({
      [failed]: false,
      [behind]: true,
      [waits]: true,
      [waitsOnFailed]: true,
      [free]: false,
      [behindPending]: false,
      [dismissed]: false,
      [sentOld]: false,
    });
    const truck = (id: string) => all.find((i) => i.id === id)?.truck;
    expect(truck(failed)).toEqual({
      id: ids.vehicle,
      plate: `D ${tag}`,
      model: 'Isuzu Forward',
    });
    expect(truck(waitsOnFailed)).toEqual({
      id: null,
      plate: `NEW ${tag}`,
      model: '',
    });
    expect(truck(dismissed)).toBeNull();

    const inGarage = await mine({ garageId: ids.garage });
    expect(inGarage.map((i) => i.id)).toEqual([failed, behind, sentOld]);
    expect((await service.list({ garageId: ids.garage })).failedCount).toBe(1);
  });
});
