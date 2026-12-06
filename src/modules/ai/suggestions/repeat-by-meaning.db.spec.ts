import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { FakeSettings } from '../../../settings/settings.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import { AiGateway } from '../ai-gateway.service';
import { AiPauseService } from '../ai-pause.service';
import { FakeAiProvider, fakeVector } from '../ai-provider.fake';
import { vectorLiteral } from '../embedding.service';
import { RepeatByMeaning } from './repeat-by-meaning';

// covers: spec 0042 AC-17. Needs AI_JOBS_DB_URL (a throwaway database).
const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('repeat link by meaning', () => {
  let db: PrismaClient;
  let step: RepeatByMeaning;
  let provider: FakeAiProvider;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const squeal = `rear brake squeal ${tag}`;
  const ids = {
    garage: '',
    vehicle: '',
    category: '',
    entry: '',
    old: '',
    oldIssue: '',
    oldFixIssue: '',
    ticket: '',
    meaning: '',
    wordOnly: '',
    sameFix: '',
  };
  const day = 86_400_000;

  const embed = (id: string, text: string) => db.$executeRaw`
    INSERT INTO issue_embeddings (issue_id, embedding, model, text_hash, updated_at)
    VALUES (${id}::uuid, ${vectorLiteral(fakeVector(text))}::vector, 'fake-embed', repeat('c', 64), now())`;
  const link = (id: string) =>
    db.repairIssue.findUniqueOrThrow({
      where: { id },
      select: { repeatOfIssueId: true, repeatMatch: true },
    });

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    const prisma = db as unknown as PrismaService;
    const settings = new FakeSettings();
    provider = new FakeAiProvider();
    step = new RepeatByMeaning(
      prisma,
      settings,
      new AiGateway(
        prisma,
        settings,
        new AiPauseService(prisma, settings),
        provider,
      ),
    );
    ids.garage = (await db.garage.create({ data: { name: `RBM ${tag}` } })).id;
    ids.vehicle = (
      await db.vehicle.create({
        data: { plateNumber: `RB${tag}`, model: 'Test' },
      })
    ).id;
    ids.category = (
      await db.issueCategory.create({
        data: {
          name: `RBM ${tag}`,
          nameKey: `rbm ${tag.toLowerCase()}`,
          sortOrder: 99,
        },
      })
    ).id;
    ids.entry = (
      await db.knowledgeEntry.create({
        data: {
          name: `Fix ${tag}`,
          nameKey: `fix ${tag.toLowerCase()}`,
          categoryId: ids.category,
          status: 'ACTIVE',
          version: 1,
          symptoms: 's',
          suggestedPriority: 'HIGH',
          createdByEmail: 'a@welinc.com',
          updatedByEmail: 'a@welinc.com',
          steps: { create: [{ position: 1, text: 'x' }] },
        },
      })
    ).id;
    const old = await db.repairTicket.create({
      data: {
        repairNumber: `RBM-O-${tag}`,
        vehicleId: ids.vehicle,
        garageId: ids.garage,
        odometer: 1,
        repairStatus: 'CLOSED',
        closedAt: new Date(Date.now() - 5 * day),
        issues: {
          create: [
            { description: squeal, categoryId: ids.category },
            {
              description: `old linked fix ${tag}`,
              knowledgeEntryId: ids.entry,
            },
          ],
        },
      },
      include: { issues: { orderBy: { createdAt: 'asc' } } },
    });
    ids.old = old.id;
    [ids.oldIssue, ids.oldFixIssue] = old.issues.map((i) => i.id);
    const mk = (description: string, extra: object = {}) => ({
      description,
      categoryId: ids.category,
      ...extra,
    });
    const t = await db.repairTicket.create({
      data: {
        repairNumber: `RBM-N-${tag}`,
        vehicleId: ids.vehicle,
        garageId: ids.garage,
        odometer: 2,
        issues: {
          create: [
            mk(squeal),
            mk(`totally different words ${tag}`, {
              repeatOfIssueId: ids.oldIssue,
            }),
            mk(`another ${tag}`, {
              knowledgeEntryId: ids.entry,
              repeatOfIssueId: ids.oldFixIssue,
            }),
          ],
        },
      },
      include: { issues: { orderBy: { createdAt: 'asc' } } },
    });
    ids.ticket = t.id;
    [ids.meaning, ids.wordOnly, ids.sameFix] = t.issues.map((i) => i.id);
    await embed(ids.oldIssue, squeal);
    await embed(ids.meaning, squeal);
    await embed(ids.wordOnly, `totally different words ${tag}`);
    await embed(ids.sameFix, `another ${tag}`);
  });

  afterAll(async () => {
    await db.repairTicket.deleteMany({
      where: { id: { in: [ids.ticket, ids.old] } },
    });
    await db.knowledgeEntry.delete({ where: { id: ids.entry } });
    await db.issueCategory.delete({ where: { id: ids.category } });
    await db.vehicle.delete({ where: { id: ids.vehicle } });
    await db.garage.delete({ where: { id: ids.garage } });
    await db.$disconnect();
  });

  it('links by meaning, clears a words only link, keeps a same linked fix link', async () => {
    await step.run(ids.ticket);
    const found = await link(ids.meaning);
    expect(found.repeatOfIssueId).toBe(ids.oldIssue);
    expect(found.repeatMatch).toBeGreaterThan(0.99);
    expect(await link(ids.wordOnly)).toEqual({
      repeatOfIssueId: null,
      repeatMatch: null,
    });
    expect((await link(ids.sameFix)).repeatOfIssueId).toBe(ids.oldFixIssue);
  });

  it('does nothing when AI is not usable', async () => {
    await db.repairIssue.update({
      where: { id: ids.meaning },
      data: { repeatOfIssueId: null, repeatMatch: null },
    });
    provider.configured = false;
    await step.run(ids.ticket);
    provider.configured = true;
    expect((await link(ids.meaning)).repeatOfIssueId).toBeNull();
  });
});
