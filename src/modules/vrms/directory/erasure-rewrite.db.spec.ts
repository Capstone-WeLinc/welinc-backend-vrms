import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { rewriteErased } from './erasure-rewrite';

// Suite spec 0012, AC-25: the bell items that name an erased person, against PostgreSQL

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('rewriteErased on bell items against PostgreSQL', () => {
  let db: PrismaClient;
  const erased = randomUUID();
  const other = randomUUID();
  const reader = randomUUID();
  // Shorter than "Deleted user", so a rewritten text grows
  const name = `Bo ${Math.random().toString(36).slice(2, 5)}`;

  const notice = (
    actorUserId: string | null,
    actorName: string,
    title: string,
    message: string,
    data: Record<string, string> = {},
  ) =>
    db.notification.create({
      data: {
        recipientUserId: reader,
        type: 'transfer.approved',
        category: 'REPAIR',
        severity: 'INFO',
        title,
        message,
        data,
        actorUserId,
        actorName,
        inApp: true,
      },
    });

  const erase = () => db.$transaction((tx) => rewriteErased(tx, erased));
  const read = (id: string) =>
    db.notification.findUniqueOrThrow({ where: { id } });

  beforeAll(() => {
    db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url }),
    });
  });

  // Each case starts with the person not yet erased
  beforeEach(async () => {
    const person = { name, email: `${erased}@example.com` };
    await db.mechanic.upsert({
      where: { authUserId: erased },
      create: { authUserId: erased, ...person },
      update: person,
    });
  });

  afterAll(async () => {
    await db.notification.deleteMany({ where: { recipientUserId: reader } });
    await db.mechanic.deleteMany({ where: { authUserId: erased } });
    await db.$disconnect();
  });

  it('keeps a full length text inside its column', async () => {
    const fill = (start: string, length: number) => start.padEnd(length, 'x');
    const { id } = await notice(
      erased,
      name,
      fill(`${name} asked `, 120),
      fill(`${name} asks to hand off: `, 300),
    );

    await erase();

    const row = await read(id);
    expect(row.title.startsWith('Deleted user asked ')).toBe(true);
    expect(row.title).toHaveLength(120);
    expect(row.message).toHaveLength(300);
  });

  it('renames the person a notice is about, not only its actor', async () => {
    const deleted = await notice(
      null,
      'VRMS',
      `${name} deleted their account`,
      `${name} deleted their account, 2 tickets unassigned.`,
      { personName: name },
    );
    const handoff = await notice(
      other,
      'Ana Cruz',
      'Transfer approved on REP-1',
      `Ana Cruz approved your handoff of ABC 123; ${name} takes over.`,
      { replacement: name },
    );

    await erase();

    expect(await read(deleted.id)).toMatchObject({
      title: 'Deleted user deleted their account',
      message: 'Deleted user deleted their account, 2 tickets unassigned.',
      data: { personName: 'Deleted user' },
    });
    expect(await read(handoff.id)).toMatchObject({
      message:
        'Ana Cruz approved your handoff of ABC 123; Deleted user takes over.',
      data: { replacement: 'Deleted user' },
    });
  });
});
