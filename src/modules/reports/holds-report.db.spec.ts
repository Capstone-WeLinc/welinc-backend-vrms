import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, RepairStatus } from '@prisma/client';
import { seedHolds } from '../../../prisma/seeds/holds.seed';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import type { PrismaService } from '../../shared/prisma.service';
import type { SettingsService } from '../../settings/settings.service';
import { ReportsService } from './reports.service';

// Spec 0049, AC-24 and AC-27: the hold seed over a small story, then the Holds report, its by
// reason breakdown and the two Repair tickets columns against PostgreSQL

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('Holds report and hold seed against PostgreSQL (spec 0049)', () => {
  let db: PrismaClient;
  let reports: ReportsService;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const hoursAgo = (h: number) => new Date(+now - h * 3_600_000);
  const ME = '11111111-1111-4111-8111-111111111111';
  const ability = buildAbility(
    ME,
    new Set<PermissionKey>(['reports.view', 'ticket.view', 'ticket.view_all']),
  );
  const tickets: Record<'held' | 'rejected' | 'twice', string> = {
    held: '',
    rejected: '',
    twice: '',
  };
  let garageId = '';
  const vehicles: string[] = [];
  const period = {
    from: hoursAgo(24 * 10)
      .toISOString()
      .slice(0, 10),
    to: now.toISOString().slice(0, 10),
  };

  const move = (
    ticketId: string,
    at: Date,
    before: RepairStatus,
    after: RepairStatus,
    note: string | null = null,
  ) =>
    db.auditLog.create({
      data: {
        repairTicketId: ticketId,
        actorName: 'Juan Mechanic',
        actorEmail: 'mech.juan@welinc.com',
        actorRole: 'MECHANIC',
        action: 'STATUS_CHANGE',
        changes: [{ field: 'repairStatus', before, after }],
        note,
        createdAt: at,
      },
    });

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    reports = new ReportsService(
      db as unknown as PrismaService,
      { get: () => 24 } as unknown as SettingsService,
    );
    garageId = (await db.garage.create({ data: { name: `HOLD ${tag}` } })).id;
    const ticket = async (
      key: keyof typeof tickets,
      status: RepairStatus,
      createdHoursAgo: number,
      dueAt: Date | null,
    ) => {
      const v = await db.vehicle.create({
        data: {
          plateNumber: `H${tag}${key}`.slice(0, 20),
          make: 'Isuzu',
          model: 'Elf',
          garageId,
        },
      });
      vehicles.push(v.id);
      const t = await db.repairTicket.create({
        data: {
          repairNumber: `REP-${tag}-${key}`,
          vehicleId: v.id,
          garageId,
          repairStatus: status,
          odometer: 1000,
          createdAt: hoursAgo(createdHoursAgo),
          statusChangedAt: hoursAgo(createdHoursAgo - 1),
          closedAt: status === 'CLOSED' ? hoursAgo(10) : null,
          dueAt,
          dueAtSource: dueAt ? 'PRIORITY' : null,
        },
      });
      tickets[key] = t.id;
    };
    await ticket(
      'held',
      RepairStatus.ON_HOLD,
      40,
      new Date(+now + 6 * 3_600_000),
    );
    await ticket('rejected', RepairStatus.CLOSED, 110, hoursAgo(20));
    await ticket('twice', RepairStatus.CLOSED, 130, hoursAgo(20));

    const parts =
      'Waiting for parts: clutch kit out of stock at the usual supplier, ordered from Manila.';
    await move(tickets.held, hoursAgo(30), 'IN_PROGRESS', 'ON_HOLD', parts);
    await move(
      tickets.rejected,
      hoursAgo(100),
      'IN_PROGRESS',
      'ON_HOLD',
      parts,
    );
    await move(tickets.rejected, hoursAgo(80), 'ON_HOLD', 'IN_PROGRESS');
    await move(tickets.twice, hoursAgo(120), 'IN_PROGRESS', 'ON_HOLD', parts);
    await move(tickets.twice, hoursAgo(110), 'ON_HOLD', 'IN_PROGRESS');
    await move(
      tickets.twice,
      hoursAgo(60),
      'IN_PROGRESS',
      'ON_HOLD',
      'Waiting for approval of cost: the tyre set is over the usual budget.',
    );
    await move(tickets.twice, hoursAgo(50), 'ON_HOLD', 'IN_PROGRESS');

    await seedHolds(db, +now, Object.values(tickets));
  });

  afterAll(async () => {
    if (!db) return;
    const ids = Object.values(tickets).filter(Boolean);
    await db.$executeRawUnsafe('ALTER TABLE audit_logs DISABLE TRIGGER USER');
    try {
      await db.$executeRaw`DELETE FROM audit_logs WHERE repair_ticket_id = ANY(${ids}::uuid[])`;
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE audit_logs ENABLE TRIGGER USER');
    }
    // Holds and their parts go with the ticket (cascade)
    await db.repairTicket.deleteMany({ where: { id: { in: ids } } });
    await db.vehicle.deleteMany({ where: { id: { in: vehicles } } });
    if (garageId) await db.garage.delete({ where: { id: garageId } });
    await db.$disconnect();
  });

  it('seeds one hold per move into On hold, with the states dealt out', async () => {
    const holds = await db.ticketHold.findMany({
      where: { repairTicketId: { in: Object.values(tickets) } },
      include: { parts: true },
      orderBy: { startedAt: 'asc' },
    });
    expect(holds).toHaveLength(4);
    const open = holds.find((h) => h.repairTicketId === tickets.held)!;
    expect(open).toMatchObject({ decision: 'PENDING', endedAt: null });
    expect(open.parts.map((p) => p.name)).toEqual(['Clutch kit']);
    const rejected = holds.find((h) => h.repairTicketId === tickets.rejected)!;
    expect(rejected).toMatchObject({
      decision: 'REJECTED',
      endCause: 'REJECTED',
    });

    const held = await db.repairTicket.findUniqueOrThrow({
      where: { id: tickets.held },
    });
    expect(held.dueAtSource).toBe('HOLD');
    expect(+held.dueAt!).toBe(+open.expectedAt + open.workLeftMinutes * 60_000);

    const actions = await db.auditLog.findMany({
      where: {
        repairTicketId: { in: Object.values(tickets) },
        action: { startsWith: 'HOLD_' },
      },
      select: { action: true },
    });
    expect(actions.map((a) => a.action).sort()).toEqual([
      'HOLD_CONFIRMED',
      'HOLD_ENDED',
      'HOLD_ENDED',
      'HOLD_REJECTED',
      'HOLD_STARTED',
      'HOLD_STARTED',
      'HOLD_STARTED',
      'HOLD_STARTED',
    ]);
  });

  it('lists the holds of the period with the summary and the by reason breakdown', async () => {
    const out = await reports.preview(
      'holds',
      { ...period, garageId },
      ability,
      ME,
      now,
    );
    expect(out.total).toBe(4);
    const summary = Object.fromEntries(out.summary.map((s) => [s.id, s.value]));
    expect(summary.holds).toBe(4);
    // 30 h open, 20 h rejected, 10 h and 10 h ended
    expect(summary.totalTime).toBe(70 * 60);
    expect(summary.topReason).toBe('Waiting for parts');
    expect(out.breakdown?.rows.map((r) => r.reason)).toEqual([
      'Waiting for parts',
      'Waiting for approval',
    ]);
    expect(out.breakdown?.rows[0]).toMatchObject({
      holds: 3,
      totalTime: 60 * 60,
    });

    const pending = await reports.preview(
      'holds',
      { ...period, garageId, decision: 'PENDING' },
      ability,
      ME,
      now,
    );
    // The open one and the one resumed before anyone decided
    expect(pending.total).toBe(2);
  });

  it('adds Time on hold and Holds to Repair tickets, leaving rejected holds out', async () => {
    const out = await reports.preview(
      'repair-tickets',
      {
        ...period,
        garageId,
        cols: 'ticketId,timeOnHold,holdCount',
        sort: 'ticketId',
        dir: 'asc',
      },
      ability,
      ME,
      now,
    );
    const by: Record<string, unknown> = Object.fromEntries(
      out.rows.map((r) => [String(r.ticketId), r]),
    );
    expect(by[`REP-${tag}-held`]).toMatchObject({
      timeOnHold: 30 * 60,
      holdCount: 1,
    });
    expect(by[`REP-${tag}-rejected`]).toMatchObject({
      timeOnHold: 0,
      holdCount: 0,
    });
    expect(by[`REP-${tag}-twice`]).toMatchObject({
      timeOnHold: 20 * 60,
      holdCount: 2,
    });
  });
});
