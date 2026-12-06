import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { PrismaService } from '../../../shared/prisma.service';
import { AiJobQueue, LEASE_MS } from './ai-job-queue';

// covers: spec 0042 AC-6 and AC-12. Needs a real Postgres with every migration applied: set
// AI_JOBS_DB_URL to a throwaway database (never the shared stack's). Skipped otherwise.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('AiJobQueue', () => {
  let db: PrismaClient;
  let queue: AiJobQueue;
  let ticket = '';
  let vehicle = '';
  let garage = '';
  const later = (ms: number) => new Date(Date.now() + ms);
  const rows = () =>
    db.aiJob.findMany({
      where: { repairTicketId: ticket },
      orderBy: { createdAt: 'asc' },
    });

  beforeAll(async () => {
    db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url }),
    });
    queue = new AiJobQueue(db as unknown as PrismaService);
    const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
    const ids = await db.$queryRawUnsafe<{ g: string; v: string; t: string }[]>(
      `WITH g AS (INSERT INTO garages (id, name, updated_at)
          VALUES (gen_random_uuid(), 'AIQ ${tag}', now()) RETURNING id),
        v AS (INSERT INTO vehicles (id, plate_number, model, updated_at)
          VALUES (gen_random_uuid(), 'AQ${tag}', 'Test', now()) RETURNING id),
        t AS (INSERT INTO repair_tickets (id, repair_number, vehicle_id, garage_id, odometer, updated_at)
          SELECT gen_random_uuid(), 'AIQ-${tag}', v.id, g.id, 1, now() FROM v, g RETURNING id)
       SELECT g.id::text AS g, v.id::text AS v, t.id::text AS t FROM g, v, t`,
    );
    ({ g: garage, v: vehicle, t: ticket } = ids[0]);
  });

  afterEach(() => db.aiJob.deleteMany({ where: { repairTicketId: ticket } }));

  afterAll(async () => {
    await db.repairTicket.delete({ where: { id: ticket } });
    await db.vehicle.delete({ where: { id: vehicle } });
    await db.garage.delete({ where: { id: garage } });
    await db.$disconnect();
  });

  it('keeps one waiting job per ticket and kind, and claims it once', async () => {
    await queue.enqueue('SUGGEST', [ticket]);
    await queue.enqueue('SUGGEST', [ticket]);
    expect(await rows()).toHaveLength(1);

    const [a, b] = await Promise.all([
      queue.claim(['SUGGEST'], later(1000)),
      queue.claim(['SUGGEST'], later(1000)),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });

  it('holds a new job back while one is running', async () => {
    await queue.enqueue('SUGGEST', [ticket]);
    const first = await queue.claim(['SUGGEST'], later(1000));
    await queue.enqueue('SUGGEST', [ticket]);
    expect(await queue.claim(['SUGGEST'], later(1000))).toBeNull();
    await queue.finish(first!);
    expect(await queue.claim(['SUGGEST'], later(1000))).not.toBeNull();
  });

  it('reclaims a run whose lease ran out, and ignores the old worker', async () => {
    await queue.enqueue('SUGGEST', [ticket]);
    const dead = await queue.claim(['SUGGEST'], later(1000));
    const again = await queue.claim(['SUGGEST'], later(LEASE_MS + 5000));
    expect(again).toMatchObject({ id: dead!.id, attempts: 1 });

    await queue.finish(dead!);
    expect((await rows())[0].status).toBe('RUNNING');
  });

  it('retries twice and then fails', async () => {
    await queue.enqueue('SUGGEST', [ticket]);
    const ends: boolean[] = [];
    for (let i = 1; i <= 3; i++) {
      const job = await queue.claim(['SUGGEST'], later(i * 10 * LEASE_MS));
      ends.push(await queue.fail(job!, 'boom'));
    }
    expect(ends).toEqual([false, false, true]);
    expect((await rows())[0]).toMatchObject({ status: 'FAILED', attempts: 3 });
  });

  it('merges a retry into a job that is already waiting', async () => {
    await queue.enqueue('SUGGEST', [ticket]);
    const running = await queue.claim(['SUGGEST'], later(1000));
    await queue.enqueue('SUGGEST', [ticket]);
    await queue.fail(running!, 'boom');
    expect((await rows()).map((r) => r.status)).toEqual(['DONE', 'PENDING']);
  });

  it('lets a manual run start while a job only waits, not while one runs', async () => {
    await queue.enqueue('SUGGEST', [ticket]);
    const user = '00000000-0000-4000-8000-000000000001';
    const manual = await queue.claimManual('SUGGEST', ticket, user);
    expect(manual).toMatchObject({ status: 'RUNNING', manual: true });
    expect(await queue.claimManual('SUGGEST', ticket, user)).toBeNull();
  });
});
