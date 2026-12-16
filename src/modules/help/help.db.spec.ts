import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import type { PrismaService } from '../../shared/prisma.service';
import { HelpService } from './help.service';

// covers: spec 0054 AC-11 and AC-12 against PostgreSQL (the date set once, an id stored once,
// two parallel PATCHes keep both). Runs when AI_JOBS_DB_URL points at a migrated database.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('HelpService against PostgreSQL (spec 0054)', () => {
  let db: PrismaClient;
  let help: HelpService;
  const people: string[] = [];

  function person(): string {
    const id = randomUUID();
    people.push(id);
    return id;
  }

  beforeAll(() => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    help = new HelpService(db as unknown as PrismaService);
  });

  afterAll(async () => {
    await db.helpProgress.deleteMany({ where: { authUserId: { in: people } } });
    await db.$disconnect();
  });

  it('answers empty with no row, then stores a step once', async () => {
    const me = person();
    await expect(help.view(me)).resolves.toEqual({
      welcomeDismissedAt: null,
      stepsDone: [],
      tipsSeen: [],
    });
    await help.change(me, { stepDone: 'ticket' });
    const again = await help.change(me, { stepDone: 'ticket' });
    expect(again.stepsDone).toEqual(['ticket']);
    expect(await help.view(me)).toEqual(again);
  });

  it('sets the dismiss date once', async () => {
    const me = person();
    const first = await help.change(me, { dismissWelcome: true });
    expect(first.welcomeDismissedAt).not.toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    const second = await help.change(me, { dismissWelcome: true });
    expect(second.welcomeDismissedAt).toBe(first.welcomeDismissedAt);
  });

  it('keeps both ids when two PATCHes race', async () => {
    const me = person();
    await Promise.all([
      help.change(me, { stepDone: 'repairs' }),
      help.change(me, { stepDone: 'reports' }),
      help.change(me, { tipSeen: 'dashboard' }),
      help.change(me, { tipSeen: 'dashboard' }),
    ]);
    const after = await help.view(me);
    expect([...after.stepsDone].sort()).toEqual(['repairs', 'reports']);
    expect(after.tipsSeen).toEqual(['dashboard']);
  });

  it('never touches another person row', async () => {
    const me = person();
    const other = person();
    await help.change(other, { tipSeen: 'history' });
    await help.change(me, { tipSeen: 'reports' });
    expect((await help.view(other)).tipsSeen).toEqual(['history']);
  });
});
