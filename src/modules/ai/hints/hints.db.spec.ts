import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { FakeSettings } from '../../../settings/settings.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import { AiGateway } from '../ai-gateway.service';
import { AiPauseService } from '../ai-pause.service';
import { AiProviderError } from '../ai-provider';
import { FakeAiProvider, fakeVector } from '../ai-provider.fake';
import type { AiTriggers } from '../suggestions/ai-triggers';
import { EmbeddingService, vectorLiteral } from '../embedding.service';
import { GuideWordSearch } from './guide-word-search';
import { HintsService } from './hints.service';

// covers: spec 0042 AC-15, AC-16. Needs a real Postgres with every migration applied:
// set AI_JOBS_DB_URL to a throwaway database. Skipped otherwise.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('typing hints', () => {
  let db: PrismaClient;
  let provider: FakeAiProvider;
  let service: HintsService;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const typed = `soft brake pedal ${tag}`;
  const ids = { garage: '', vehicle: '', other: '', category: '', entry: '' };
  const tickets: string[] = [];
  const admin = {
    sub: '00000000-0000-4000-8000-000000000002',
    email: 'chief@welinc.com',
    roles: [{ system: 'VRMS', role: 'ADMIN' }],
  };
  const ask = (extra: object = {}) =>
    service.hints(
      { text: typed, ...extra },
      { sub: admin.sub } as never,
      defaultAbility(admin),
    );

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    const prisma = db as unknown as PrismaService;
    const settings = new FakeSettings();
    provider = new FakeAiProvider();
    const ai = new AiGateway(
      prisma,
      settings,
      new AiPauseService(prisma, settings),
      provider,
    );
    const embeddings = new EmbeddingService(prisma, settings, ai, {
      ticketChanged: () => Promise.resolve(),
    } as unknown as AiTriggers);
    class Words extends GuideWordSearch {
      search = () =>
        Promise.resolve([{ entryId: ids.entry, name: `Brake bleed ${tag}` }]);
    }
    service = new HintsService(prisma, settings, ai, new Words());

    ids.garage = (await db.garage.create({ data: { name: `HNT ${tag}` } })).id;
    ids.vehicle = (
      await db.vehicle.create({ data: { plateNumber: `H${tag}`, model: 'T' } })
    ).id;
    ids.other = (
      await db.vehicle.create({ data: { plateNumber: `O${tag}`, model: 'T' } })
    ).id;
    ids.category = (
      await db.issueCategory.create({
        data: {
          name: `HNT ${tag}`,
          nameKey: `hnt ${tag.toLowerCase()}`,
          sortOrder: 99,
        },
      })
    ).id;
    ids.entry = (
      await db.knowledgeEntry.create({
        data: {
          name: `Brake bleed ${tag}`,
          nameKey: `brake bleed ${tag.toLowerCase()}`,
          categoryId: ids.category,
          status: 'ACTIVE',
          version: 1,
          symptoms: 'soft pedal',
          suggestedPriority: 'HIGH',
          createdByEmail: admin.email,
          updatedByEmail: admin.email,
          steps: { create: [{ position: 1, text: 'Bleed' }] },
        },
      })
    ).id;
    const vector = vectorLiteral(fakeVector(typed));
    await db.$executeRaw`
      INSERT INTO knowledge_entry_embeddings (entry_id, embedding, model, text_hash, updated_at)
      VALUES (${ids.entry}::uuid, ${vector}::vector, 'fake-embed', repeat('a', 64), now())`;

    const make = async (
      n: string,
      vehicleId: string,
      status: 'OPEN' | 'CLOSED',
      closedDaysAgo: number | null,
    ) => {
      const t = await db.repairTicket.create({
        data: {
          repairNumber: `HNT-${tag}-${n}`,
          vehicleId,
          garageId: ids.garage,
          odometer: 1,
          repairStatus: status,
          closedAt:
            closedDaysAgo === null
              ? null
              : new Date(Date.now() - closedDaysAgo * 86_400_000),
          issues: { create: [{ description: typed }] },
        },
        include: { issues: true },
      });
      tickets.push(t.id);
      await embeddings.embedIssues(t.issues);
      return t;
    };
    await make('OPEN', ids.vehicle, 'OPEN', null);
    await make('REC', ids.vehicle, 'CLOSED', 12);
    await make('OLD', ids.other, 'CLOSED', 400);
  });

  beforeEach(async () => {
    provider.failWith = null;
    await db.aiProviderState.update({
      where: { id: 1 },
      data: { consecutiveFailures: 0, pausedUntil: null, trialUntil: null },
    });
  });

  afterAll(async () => {
    await db.repairTicket.deleteMany({ where: { id: { in: tickets } } });
    await db.knowledgeEntry.delete({ where: { id: ids.entry } });
    await db.issueCategory.delete({ where: { id: ids.category } });
    await db.vehicle.deleteMany({
      where: { id: { in: [ids.vehicle, ids.other] } },
    });
    await db.garage.delete({ where: { id: ids.garage } });
    await db.$disconnect();
  });

  it('names the guide by meaning with a percent', async () => {
    const view = await ask();
    expect(view.meaning).toBe(true);
    expect(view.knownFixes).toEqual([
      { entryId: ids.entry, name: `Brake bleed ${tag}`, match: 100 },
    ]);
  });

  it('warns about a repeat on the same truck inside the window only', async () => {
    const same = await ask({ vehicleId: ids.vehicle });
    expect(same.repeat).toMatchObject([
      { repairNumber: `HNT-${tag}-REC`, issue: 1, daysAgo: 12 },
    ]);
    // The other truck's match closed 400 days ago, outside tickets.repeat_repair_days
    expect((await ask({ vehicleId: ids.other })).repeat).toEqual([]);
    expect((await ask()).repeat).toEqual([]);
  });

  it('warns when the same words sit on the open ticket or earlier on the form', async () => {
    const open = await db.repairTicket.findUniqueOrThrow({
      where: { repairNumber: `HNT-${tag}-OPEN` },
      include: { issues: true },
    });
    const onTicket = await ask({ ticketId: open.id });
    expect(onTicket.alreadyOpen).toMatchObject([
      { repairNumber: `HNT-${tag}-OPEN`, issue: 1 },
    ]);
    // Editing that very issue is never "already open" against itself
    expect(
      (await ask({ ticketId: open.id, issueId: open.issues[0].id }))
        .alreadyOpen,
    ).toEqual([]);
    expect(
      (await ask({ draftIssues: ['other words xyz', typed] })).alreadyListed,
    ).toEqual([2]);
  });

  it('answers by words with meaning false when the provider fails', async () => {
    provider.failWith = new AiProviderError('down');
    const view = await ask({ draftIssues: [typed] });
    expect(view).toEqual({
      meaning: false,
      knownFixes: [
        { entryId: ids.entry, name: `Brake bleed ${tag}`, match: null },
      ],
      alreadyListed: [],
      alreadyOpen: [],
      repeat: [],
    });
  });
});
