import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import type { PrismaService } from '../../shared/prisma.service';
import { ACTIVITY_WINDOW_MS, PersonActivity } from '../../auth/person-activity';
import type { MechanicRoster } from './mechanic-roster.service';
import { MechanicWorkService } from './mechanic-work.service';

// covers: spec 0050 AC-26 (lastJobDoneAt finds a move to For verification behind 200 newer status
// moves, through a real jsonb containment) and AC-27 (the conditional last active write holds
// across replicas). Needs AI_JOBS_DB_URL (a throwaway database); skipped otherwise.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;
const flush = () => new Promise((resolve) => setTimeout(resolve, 200));

suite('Users page reads on a real database (spec 0050)', () => {
  let db: PrismaClient;
  const tag = Math.random().toString(36).slice(2, 8);
  const person = randomUUID();
  const other = randomUUID();

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    await db.mechanic.create({
      data: { authUserId: person, name: `Users Page ${tag}` },
    });
    await db.vrmsPerson.create({
      data: {
        authUserId: person,
        name: `Users Page ${tag}`,
        email: `users.page.${tag}@welinc.com`,
        roles: ['MECHANIC'],
        temporaryRoles: [],
        isActive: true,
        deleted: false,
      },
    });
  });

  afterAll(async () => {
    // audit_logs is append only; the throwaway database is dropped after the run
    await db.vrmsPerson.deleteMany({ where: { authUserId: person } });
    await db.$disconnect();
  });

  it('finds the newest own move to For verification behind 200 newer status moves', async () => {
    const base = Date.parse('2026-12-01T00:00:00.000Z');
    const move = (
      actorUserId: string,
      after: string,
      at: number,
      action = 'STATUS_CHANGE',
    ) => ({
      actorUserId,
      action,
      changes: [{ field: 'repairStatus', before: 'IN_PROGRESS', after }],
      createdAt: new Date(at),
    });
    await db.auditLog.createMany({
      data: [
        move(person, 'FOR_VERIFICATION', base - 86_400_000),
        move(person, 'FOR_VERIFICATION', base),
        ...Array.from({ length: 200 }, (_, i) =>
          move(
            person,
            i % 2 ? 'ON_HOLD' : 'IN_PROGRESS',
            base + (i + 1) * 1000,
          ),
        ),
        // Newer, but not theirs or not a STATUS_CHANGE: never counted
        move(other, 'FOR_VERIFICATION', base + 500_000),
        move(person, 'FOR_VERIFICATION', base + 600_000, 'STATUS_OVERRIDE'),
      ],
    });
    const service = new MechanicWorkService(
      db as unknown as PrismaService,
      {} as MechanicRoster,
    );
    const result = await service.openTickets(person);
    expect(result.lastJobDoneAt).toBe(new Date(base).toISOString());
    expect(result.current).toBeNull();
  });

  it('moves lastActiveAt at most once per 10 minutes, even from another replica', async () => {
    const t0 = Date.parse('2026-12-11T00:00:00.000Z');
    const read = async () =>
      (
        await db.vrmsPerson.findUniqueOrThrow({
          where: { authUserId: person },
          select: { lastActiveAt: true },
        })
      ).lastActiveAt?.toISOString() ?? null;

    new PersonActivity(db as unknown as PrismaService).touch(person, t0);
    await flush();
    expect(await read()).toBe(new Date(t0).toISOString());

    // A second replica (its own empty map) inside the window writes nothing
    new PersonActivity(db as unknown as PrismaService).touch(
      person,
      t0 + 60_000,
    );
    await flush();
    expect(await read()).toBe(new Date(t0).toISOString());

    const later = t0 + ACTIVITY_WINDOW_MS + 1;
    new PersonActivity(db as unknown as PrismaService).touch(person, later);
    await flush();
    expect(await read()).toBe(new Date(later).toISOString());

    // Someone with no vrms_people row updates nothing and throws nothing
    new PersonActivity(db as unknown as PrismaService).touch(
      randomUUID(),
      later,
    );
    await flush();
  });
});
