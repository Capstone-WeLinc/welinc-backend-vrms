import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import {
  defaultAbility,
  defaultKeys,
} from '../../../auth/permissions/permissions.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import { hiddenAuditEvents, type AuditChange } from '../audit-events';
import { AuditLogExportService } from './audit-log-export.service';
import { AuditListQueryDto } from './audit-log.dto';
import { hiddenSql } from './audit-log-sql';
import { AuditLogService } from './audit-log.service';

// covers: spec 0045 AC-2, AC-3, AC-5 to AC-9, AC-16, AC-26 to AC-28. Needs a real Postgres with
// every migration applied: set AI_JOBS_DB_URL to a throwaway database. Skipped otherwise.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

type Person = { id: string | null; name: string | null; role: string | null };

suite('audit log list (spec 0045)', () => {
  let db: PrismaClient;
  let service: AuditLogService;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const garages = { main: '', other: '' };
  const vehicles: string[] = [];
  const tickets: string[] = [];
  const rows: string[] = [];
  const extraGarages: string[] = [];
  const ann: Person = {
    id: randomUUID(),
    name: `Ann ${tag}`,
    role: 'MECHANIC',
  };
  const ben: Person = {
    id: randomUUID(),
    name: `Ben ${tag}`,
    role: 'CHIEF_MECHANIC',
  };
  const system: Person = { id: null, name: 'VRMS', role: 'SYSTEM' };
  const vmms: Person = { id: null, name: 'VMMS', role: 'SYSTEM' };
  const bms: Person = { id: null, name: 'BMS', role: 'SYSTEM' };

  const admin = {
    sub: randomUUID(),
    roles: [{ system: 'VRMS', role: 'ADMIN' }],
  };
  const everything = () => defaultAbility(admin);
  const noCosts = () => {
    const keys = defaultKeys(['ADMIN']);
    keys.delete('ticket.costs.view');
    return buildAbility(admin.sub, keys);
  };
  const limited = (...ids: string[]) => defaultAbility(admin, ids);

  const field = (
    name: string,
    before: string | null,
    after: string | null,
  ): AuditChange => ({ field: name, before, after });

  /** Minutes after 10:00 Manila on 2031-05-10. */
  const at = (minutes: number) =>
    new Date(Date.UTC(2031, 4, 10, 2, 0) + minutes * 60_000);

  async function ticket(garage = garages.main, plate?: string) {
    const n = vehicles.length;
    const vehicle = await db.vehicle.create({
      data: {
        plateNumber: plate ?? `A${n} ${tag}`,
        make: 'Isuzu',
        model: 'Forward',
      },
    });
    vehicles.push(vehicle.id);
    const created = await db.repairTicket.create({
      data: {
        repairNumber: `AUD-${tag}-${n}`,
        vehicleId: vehicle.id,
        garageId: garage,
        odometer: 1,
      },
    });
    tickets.push(created.id);
    return { id: created.id, vehicleId: vehicle.id, n };
  }

  async function log(
    ticketId: string | null,
    action: string,
    minutes: number,
    options: {
      by?: Person;
      changes?: AuditChange[];
      note?: string | null;
      createdAt?: Date;
    } = {},
  ) {
    const by = options.by ?? ann;
    const row = await db.auditLog.create({
      data: {
        id: randomUUID(),
        repairTicketId: ticketId,
        action,
        actorUserId: by.id,
        actorName: by.name,
        actorEmail: by.id ? `${by.id}@welinc.com` : null,
        actorRole: by.role,
        changes: options.changes ?? [],
        note: options.note ?? null,
        createdAt: options.createdAt ?? at(minutes),
      },
    });
    rows.push(row.id);
    return row.id;
  }

  const tick = (ticketId: string, minutes: number, by = ann) =>
    log(ticketId, 'STEP_CHECKED', minutes, {
      by,
      changes: [field('step', null, `${minutes}. Torque`)],
    });
  const photo = (ticketId: string, minutes: number, kind = 'PROOF') =>
    log(ticketId, 'ATTACHMENT_ADDED', minutes, {
      changes: [
        field('attachment', null, `File: ${minutes}.jpg`),
        field('kind', null, kind),
      ],
    });

  const query = (extra: Record<string, unknown> = {}) =>
    plainToInstance(AuditListQueryDto, {
      from: '2031-05-01',
      to: '2031-06-01',
      ...extra,
    });
  const list = (extra: Record<string, unknown> = {}, ability = everything()) =>
    service.list(query(extra), ability);
  const ids = async (extra: Record<string, unknown>, ability = everything()) =>
    (await list(extra, ability)).data.map((r) => r.id);

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    service = new AuditLogService(db as unknown as PrismaService);
    garages.main = (
      await db.garage.create({ data: { name: `AUD MAIN ${tag}` } })
    ).id;
    garages.other = (
      await db.garage.create({ data: { name: `AUD OTHER ${tag}` } })
    ).id;
  });

  afterAll(async () => {
    // The throwaway database only: this test's own rows, with the append only trigger off
    await db.$executeRawUnsafe('ALTER TABLE audit_logs DISABLE TRIGGER USER');
    await db.$executeRaw`DELETE FROM audit_logs WHERE id = ANY(${rows}::uuid[])`;
    await db.$executeRawUnsafe('ALTER TABLE audit_logs ENABLE TRIGGER USER');
    await db.repairTicket.deleteMany({ where: { id: { in: tickets } } });
    await db.vehicle.deleteMany({ where: { id: { in: vehicles } } });
    await db.garage.deleteMany({
      where: { id: { in: [garages.main, garages.other, ...extraGarages] } },
    });
    await db.$disconnect();
  });

  describe('runs', () => {
    it('folds 9 ticks into one row with count 9, the newest', async () => {
      const t = await ticket();
      let last = '';
      for (let i = 0; i < 9; i++) last = await tick(t.id, i);
      const page = await list({ vehicleId: t.vehicleId });
      expect(page.total).toBe(1);
      expect(page.data).toHaveLength(1);
      expect(page.data[0]).toMatchObject({
        id: last,
        count: 9,
        title: '9 steps ticked',
        summary: { lead: '9 steps ticked', tone: 'quiet' },
        truck: { plate: `A${t.n} ${tag}`, model: 'Isuzu Forward' },
        garage: { id: garages.main },
        actor: { source: 'PERSON', id: ann.id, role: 'MECHANIC' },
      });
    });

    it('lets a photo sit between ticks: two rows, not three', async () => {
      const t = await ticket();
      await tick(t.id, 0);
      await photo(t.id, 1);
      await tick(t.id, 2);
      const page = await list({ vehicleId: t.vehicleId });
      expect(page.data.map((r) => r.title)).toEqual([
        '2 steps ticked',
        '1 photo added',
      ]);
    });

    it("doesn't split one mechanic's run with another's", async () => {
      const t = await ticket();
      await tick(t.id, 0, ann);
      await tick(t.id, 1, ben);
      await tick(t.id, 2, ann);
      await tick(t.id, 3, ben);
      const page = await list({ vehicleId: t.vehicleId });
      expect(page.data.map((r) => [r.actor.name, r.count])).toEqual([
        [ben.name, 2],
        [ann.name, 2],
      ]);
    });

    it('splits a run at a status change and at Manila midnight', async () => {
      const t = await ticket();
      await tick(t.id, 0);
      await log(t.id, 'STATUS_CHANGE', 1);
      await tick(t.id, 2);
      await log(t.id, 'STEP_CHECKED', 0, {
        createdAt: new Date('2031-05-12T15:59:00Z'),
      });
      await log(t.id, 'STEP_CHECKED', 0, {
        createdAt: new Date('2031-05-12T16:01:00Z'),
      });
      const page = await list({ vehicleId: t.vehicleId });
      expect(page.data.map((r) => r.count)).toEqual([1, 1, 1, 1, 1]);
    });

    it('gives at most one row per kind of step change in one save', async () => {
      const t = await ticket();
      const actions = [
        'STEP_ADDED',
        'STEP_EDITED',
        'STEP_MOVED',
        'STEP_REMOVED',
      ];
      for (let i = 0; i < 40; i++) await log(t.id, actions[i % 4], i);
      const page = await list({ vehicleId: t.vehicleId });
      expect(page.data.map((r) => r.count)).toEqual([10, 10, 10, 10]);
    });

    it('never groups documents, and keeps photo kinds apart', async () => {
      const t = await ticket();
      await photo(t.id, 0, 'RECEIPT');
      await photo(t.id, 1, 'RECEIPT');
      await photo(t.id, 2, 'VEHICLE_PHOTO');
      await photo(t.id, 3, 'PROOF');
      const page = await list({ vehicleId: t.vehicleId });
      expect(page.data.map((r) => r.count)).toEqual([1, 1, 1, 1]);
    });

    it('pages without repeating or skipping a row', async () => {
      const t = await ticket();
      for (let i = 0; i < 7; i++) {
        await tick(t.id, i * 3);
        await tick(t.id, i * 3 + 1);
        await log(t.id, 'STATUS_CHANGE', i * 3 + 2);
      }
      const all = await ids({ vehicleId: t.vehicleId });
      expect(all).toHaveLength(14);
      const paged: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await list({
          vehicleId: t.vehicleId,
          limit: 3,
          ...(cursor && { cursor }),
        });
        expect(page.total).toBe(cursor ? null : 14);
        paged.push(...page.data.map((r) => r.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(paged).toEqual(all);
    });
  });

  describe('filters', () => {
    let t: Awaited<ReturnType<typeof ticket>>;
    const found: Record<string, string> = {};

    beforeAll(async () => {
      t = await ticket(garages.main, `FLT ${tag}`);
      found.status = await log(t.id, 'STATUS_CHANGE', 0, {
        changes: [field('repairStatus', 'OPEN', 'ASSIGNED')],
        note: `100% sure ${tag}`,
      });
      found.cost = await log(t.id, 'COST_UPDATE', 1, {
        by: ben,
        changes: [field('partsCost', '1.00', '2.00')],
        note: `secret price ${tag}`,
      });
      found.due = await log(t.id, 'TICKET_EDITED', 2, {
        by: system,
        changes: [field('dueAt', null, '2031-05-20T00:00:00.000Z')],
        note: '   ',
      });
      found.priority = await log(t.id, 'TICKET_EDITED', 3, {
        by: vmms,
        changes: [field('priority', 'LOW', 'HIGH')],
      });
      found.mechanic = await log(t.id, 'MECHANIC_ASSIGNED', 4, {
        by: bms,
        changes: [field('mechanic', null, 'Cy')],
      });
      // A time change names a mechanic too, but it is not a "Mechanic" change
      found.time = await log(t.id, 'TIME_ADDED', 5, {
        changes: [field('mechanic', null, 'Cy')],
      });
      found.garage = await log(t.id, 'GARAGE_CHANGE', 6, {
        changes: [field('garage', 'A', 'B')],
      });
      found.issue = await log(t.id, 'ISSUE_ADDED', 7, {
        changes: [field('issue', null, '[Brakes] x')],
      });
      found.guide = await log(t.id, 'KNOWLEDGE_LINK', 8, {
        changes: [field('knowledgeEntry', null, 'Guide')],
      });
    });

    const only = (extra: Record<string, unknown>, ability = everything()) =>
      ids({ vehicleId: t.vehicleId, ...extra }, ability);

    it('searches the plate with or without its space, the ticket and the reason', async () => {
      expect(await only({ q: `FLT${tag}` })).toHaveLength(9);
      expect(await only({ q: `flt ${tag}` })).toHaveLength(9);
      expect(await only({ q: `AUD-${tag}-${t.n}` })).toHaveLength(9);
      expect(await only({ q: 'forward' })).toHaveLength(9);
      expect(await only({ q: '100% s' })).toEqual([found.status]);
      expect(await only({ q: '%%' })).toHaveLength(0);
      // Under 2 characters the search is ignored
      expect(await only({ q: 'z' })).toHaveLength(9);
    });

    it('takes several people and sources, any of them', async () => {
      expect(await only({ people: `${ben.id},BMS` })).toEqual([
        found.mechanic,
        found.cost,
      ]);
      expect(await only({ people: 'SYSTEM' })).toEqual([found.due]);
      expect(await only({ people: 'VMMS' })).toEqual([found.priority]);
    });

    it('filters by each field group', async () => {
      for (const key of [
        'status',
        'cost',
        'due',
        'priority',
        'mechanic',
        'garage',
        'issue',
        'guide',
      ]) {
        expect([key, await only({ field: key })]).toEqual([key, [found[key]]]);
      }
      expect(await only({ field: 'nonsense' })).toHaveLength(0);
    });

    it('filters by reason, change, role and ticket, joined with and', async () => {
      expect(await only({ reason: 'yes' })).toEqual([found.cost, found.status]);
      expect(await only({ reason: 'no' })).toHaveLength(7);
      expect(await only({ change: 'COSTS' })).toEqual([found.cost]);
      expect(await only({ change: 'STATUS_CHANGE,COSTS' })).toHaveLength(2);
      expect(await only({ change: 'OLD_ACTION' })).toHaveLength(0);
      expect(await only({ change: 'WORTH_CHECKING' })).toHaveLength(0);
      expect(await only({ role: 'CHIEF_MECHANIC' })).toEqual([found.cost]);
      expect(await only({ role: 'C_GONE' })).toHaveLength(0);
      expect(await only({ ticket: `${tag}-${t.n}` })).toHaveLength(9);
      expect(await only({ role: 'CHIEF_MECHANIC', reason: 'no' })).toHaveLength(
        0,
      );
    });

    it('keeps costs out of the rows, the count, the search and the filters', async () => {
      const page = await list({ vehicleId: t.vehicleId }, noCosts());
      expect(page.total).toBe(8);
      expect(page.data.map((r) => r.id)).not.toContain(found.cost);
      for (const extra of [
        { q: 'secret price' },
        { field: 'cost' },
        { change: 'COSTS' },
        { change: 'COST_UPDATE' },
      ]) {
        expect(await only(extra, noCosts())).toHaveLength(0);
      }
    });

    it('hides the same rows as hiddenAuditEvents', async () => {
      const t2 = await ticket();
      for (const kind of ['RECEIPT', 'OTHER_DOCUMENT', 'PROOF']) {
        await photo(t2.id, 0, kind);
        await log(t2.id, 'ATTACHMENT_REMOVED', 1, {
          changes: [field('kind', null, kind)],
        });
        await log(t2.id, 'ATTACHMENT_MOVED', 2, {
          changes: [field('kind', 'PROOF', kind)],
        });
      }
      await log(t2.id, 'COST_UPDATE', 3);
      const viaPrisma = await db.auditLog.findMany({
        where: {
          AND: [{ repairTicketId: t2.id }, hiddenAuditEvents(false)!],
        },
        select: { id: true },
      });
      const viaSql = await db.$queryRaw<{ id: string }[]>`
        SELECT a.id FROM audit_logs a
        WHERE a.repair_ticket_id = ${t2.id}::uuid AND ${hiddenSql(false)}`;
      const sorted = (r: { id: string }[]) => r.map((x) => x.id).sort();
      expect(sorted(viaSql)).toEqual(sorted(viaPrisma));
      expect(viaSql).toHaveLength(5);
    });
  });

  describe('garage', () => {
    let mine = '';
    let theirs = '';
    let byId = '';
    let byName = '';
    let unrelated = '';
    let report = '';
    const dee: Person = { id: randomUUID(), name: `Dee ${tag}`, role: 'ADMIN' };
    const people = () => ({ people: dee.id! });

    beforeAll(async () => {
      mine = await log((await ticket(garages.main)).id, 'LOCKED', 100, {
        by: dee,
      });
      theirs = await log((await ticket(garages.other)).id, 'LOCKED', 101, {
        by: dee,
      });
      byId = await log(null, 'PERSON_GARAGES_CHANGED', 102, {
        by: dee,
        changes: [
          field('person', 'Cy', 'Cy'),
          field('personGarages', 'Old name', null),
          field(
            'personGarageIds',
            `${garages.other},${garages.main}`,
            garages.other,
          ),
        ],
      });
      byName = await log(null, 'PERSON_GARAGES_CHANGED', 103, {
        by: dee,
        changes: [
          field('person', 'Cy', 'Cy'),
          field('personGarages', null, `AUD MAIN ${tag}`),
        ],
      });
      unrelated = await log(null, 'PERSON_GARAGES_CHANGED', 104, {
        by: dee,
        changes: [
          field('personGarages', `AUD MAIN ${tag}`, `AUD MAIN ${tag}, X`),
          field('personGarageIds', garages.main, `${garages.main},x`),
        ],
      });
      report = await log(null, 'REPORT_EXPORTED', 105, { by: dee });
    });

    it('shows everything with no garage picked', async () => {
      expect(await ids(people())).toEqual(
        expect.arrayContaining([mine, theirs, byId, byName, unrelated, report]),
      );
    });

    it('keeps a Garages changed row that added or removed the picked garage', async () => {
      const found = await ids({ ...people(), garageId: garages.main });
      expect(found).toEqual([byName, byId, mine]);
    });

    it('never gives a limited caller a row about no ticket', async () => {
      const ability = limited(garages.main);
      expect(await ids(people(), ability)).toEqual([mine]);
      expect(
        await ids({ ...people(), garageId: garages.main }, ability),
      ).toEqual([mine]);
      expect(
        await ids({ ...people(), garageId: garages.other }, ability),
      ).toEqual([]);
    });
  });

  describe('detail', () => {
    const detail = (id: string, ability = everything()) =>
      service.detail(id, ability);

    it('answers a row inside a run as the run, items oldest first', async () => {
      const t = await ticket();
      const first = await tick(t.id, 0);
      await tick(t.id, 1);
      const last = await tick(t.id, 2);
      const row = await detail(first);
      expect(row).toMatchObject({
        id: last,
        count: 3,
        title: '3 steps ticked',
        fields: [],
        about: null,
        movedFrom: null,
        nearby: [],
      });
      expect(row.items.map((i) => i.text)).toEqual([
        '0. Torque',
        '1. Torque',
        '2. Torque',
      ]);
      expect(row.items[0].id).toBe(first);
    });

    it('shows up to 5 rows around the open one, filling from the other side', async () => {
      const t = await ticket();
      const made: string[] = [];
      for (let i = 0; i < 8; i++) made.push(await log(t.id, 'LOCKED', i));
      const near = async (i: number) =>
        (await detail(made[i])).nearby.map((n) => made.indexOf(n.id));
      expect(await near(4)).toEqual([6, 5, 4, 3, 2]);
      expect(await near(7)).toEqual([7, 6, 5, 4, 3]);
      expect(await near(0)).toEqual([4, 3, 2, 1, 0]);
      expect(await near(6)).toEqual([7, 6, 5, 4, 3]);
    });

    it('names the newest move and whom a garage row is about', async () => {
      const t = await ticket();
      await log(t.id, 'GARAGE_CHANGE', 0, {
        changes: [field('garage', 'First', 'Second')],
      });
      const open = await log(t.id, 'LOCKED', 1);
      await log(t.id, 'GARAGE_CHANGE', 2, {
        changes: [field('garage', 'Second', 'Third')],
      });
      expect((await detail(open)).movedFrom).toEqual({
        garage: 'Second',
        at: at(2).toISOString(),
      });
      const person = await log(null, 'PERSON_GARAGES_CHANGED', 3, {
        changes: [
          field('person', 'Cy', 'Cy'),
          field('personGarages', null, 'A'),
        ],
      });
      const home = await log(null, 'MECHANIC_GARAGE_CHANGED', 4, {
        changes: [field('mechanic', 'Di', 'Di')],
      });
      expect(await detail(person)).toMatchObject({
        about: 'Cy',
        movedFrom: null,
        nearby: [],
      });
      expect((await detail(home)).about).toBe('Di');
    });

    it('is 404 for a missing row, a hidden row and a row outside the garages', async () => {
      const t = await ticket(garages.other);
      const cost = await log(t.id, 'COST_UPDATE', 0);
      const plain = await log(t.id, 'LOCKED', 1);
      const code = { response: { code: 'AUDIT_EVENT_NOT_FOUND' } };
      await expect(detail(randomUUID())).rejects.toMatchObject(code);
      await expect(detail(cost, noCosts())).rejects.toMatchObject(code);
      await expect(detail(plain, limited(garages.main))).rejects.toMatchObject(
        code,
      );
      expect((await detail(plain, noCosts())).nearby).toEqual([]);
      expect((await detail(plain)).nearby).toHaveLength(2);
    });
  });

  describe('export', () => {
    it('writes one line per stored row, and logs the export', async () => {
      const t = await ticket();
      for (let i = 0; i < 9; i++) await tick(t.id, i);
      await log(t.id, 'COST_UPDATE', 20);
      const caller = {
        ...admin,
        email: 'audit@welinc.com',
        name: 'Audit Admin',
      };
      const body: string[] = [];
      const res = {
        headersSent: false,
        destroyed: false,
        writableFinished: true,
        writableNeedDrain: false,
        on: () => res,
        status: () => res,
        setHeader: () => res,
        write: (chunk: string) => body.push(chunk) > 0,
        end: () => res,
        destroy: () => res,
      };
      const filters = query({ vehicleId: t.vehicleId });
      await new AuditLogExportService(db as unknown as PrismaService).export(
        filters,
        noCosts(),
        caller as never,
        res as never,
      );
      const logged = await db.auditLog.findMany({
        where: { actorUserId: admin.sub, action: 'AUDIT_EXPORTED' },
        select: { id: true },
      });
      rows.push(...logged.map((r) => r.id));

      const lines = body.join('').trim().split('\r\n').slice(1);
      expect(lines).toHaveLength(9);
      expect(lines[0]).toContain('Step ticked,8. Torque');
      expect(logged).toHaveLength(1);
    });
  });

  describe('choices', () => {
    it('offers the people, roles and trucks of the picked garage', async () => {
      const garage = await db.garage.create({
        data: { name: `AUD THIRD ${tag}` },
      });
      extraGarages.push(garage.id);
      const eve: Person = {
        id: randomUUID(),
        name: `Eve ${tag}`,
        role: 'C_EVE',
      };
      const gone: Person = {
        id: randomUUID(),
        name: 'Deleted user',
        role: 'MECHANIC',
      };
      const t = await ticket(garage.id);
      await log(t.id, 'LOCKED', 0, { by: eve });
      await log(t.id, 'LOCKED', 1, { by: gone });
      await log(t.id, 'LOCKED', 2, { by: system });

      const found = await service.choices(garage.id, everything());
      expect(found.people).toEqual([
        { id: eve.id, name: eve.name, role: 'C_EVE' },
      ]);
      expect(found.roles).toEqual(['C_EVE', 'MECHANIC']);
      expect(found.trucks).toEqual([
        {
          id: t.vehicleId,
          plate: `A${t.n} ${tag}`,
          model: 'Isuzu Forward',
        },
      ]);
      expect(
        (await service.choices(garage.id, limited(garages.main))).trucks,
      ).toEqual([]);

      const without = await service.choices(undefined, noCosts());
      expect(without.changes.map((c) => c.category)).not.toContain('COSTS');
      expect(without.fields.map((f) => f.key)).not.toContain('cost');
      expect(without.worthChecking).toContain('UNLOCK');
    });
  });

  it('refuses badly formed values and takes unknown well formed ones', () => {
    const errors = (extra: Record<string, unknown>) =>
      validateSync(query(extra)).length;
    expect(errors({ people: 'someone' })).toBeGreaterThan(0);
    expect(errors({ change: 'drop table' })).toBeGreaterThan(0);
    expect(errors({ role: 'x y' })).toBeGreaterThan(0);
    expect(errors({ garageId: 'x' })).toBeGreaterThan(0);
    expect(errors({ reason: 'maybe' })).toBeGreaterThan(0);
    expect(errors({ change: 'OLD_THING', field: 'zzz' })).toBe(0);
  });
});
