import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { FakeSettings } from '../../../settings/settings.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import { AiGateway } from '../ai-gateway.service';
import { AiPauseService } from '../ai-pause.service';
import { FakeAiProvider, fakeVector } from '../ai-provider.fake';
import { AiProviderError } from '../ai-provider';
import type { AiTriggers } from './ai-triggers';
import { EmbeddingService, vectorLiteral } from '../embedding.service';
import { AiJobQueue } from '../jobs/ai-job-queue';
import type { AiJobWorker } from '../jobs/ai-job-worker';
import { acceptSuggestion } from './suggestion-accept';
import { RepeatByMeaning } from './repeat-by-meaning';
import { SuggestionPipeline } from './suggestion-pipeline';
import { SuggestionsService } from './suggestions.service';

// covers: spec 0042 AC-6 to AC-10b, AC-12. Needs a real Postgres with every migration applied:
// set AI_JOBS_DB_URL to a throwaway database (never the shared stack's). Skipped otherwise.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('per issue suggestions', () => {
  let db: PrismaClient;
  let provider: FakeAiProvider;
  let queue: AiJobQueue;
  let service: SuggestionsService;
  const ids = {
    garage: '',
    vehicle: '',
    ticket: '',
    category: '',
    entry: '',
    brakes: '',
    wiring: '',
  };
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const admin = {
    sub: '00000000-0000-4000-8000-000000000002',
    email: 'chief@welinc.com',
    roles: [{ system: 'VRMS', role: 'ADMIN' }],
  };
  let ability: ReturnType<typeof defaultAbility>;
  const reply = {
    issues: [
      { issue: 1, notes: ['Check the rear lines'] },
      { issue: 2, causes: ['Chafed loom'], parts: ['Fuse'], hours: 2 },
    ],
  };
  const list = () => service.list(ids.ticket, admin as never, ability);
  const stored = () =>
    db.aiIssueSuggestion.findMany({
      where: { repairTicketId: ids.ticket, isCurrent: true },
    });

  beforeAll(async () => {
    ability = defaultAbility(admin);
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
    queue = new AiJobQueue(prisma);
    service = new SuggestionsService(
      prisma,
      settings,
      ai,
      queue,
      { register: () => undefined } as unknown as AiJobWorker,
      new SuggestionPipeline(prisma, settings, embeddings, ai),
      new RepeatByMeaning(prisma, settings, ai),
    );

    ids.garage = (await db.garage.create({ data: { name: `AIS ${tag}` } })).id;
    ids.vehicle = (
      await db.vehicle.create({
        data: { plateNumber: `AS${tag}`, model: 'Test' },
      })
    ).id;
    ids.category = (
      await db.issueCategory.create({
        data: {
          name: `AIS ${tag}`,
          nameKey: `ais ${tag.toLowerCase()}`,
          sortOrder: 99,
        },
      })
    ).id;
    const ticket = await db.repairTicket.create({
      data: {
        repairNumber: `AIS-${tag}`,
        vehicleId: ids.vehicle,
        garageId: ids.garage,
        odometer: 1,
        issues: {
          create: [
            { description: `soft brake pedal ${tag}` },
            {
              description: `dash lights flicker ${tag}`,
              createdAt: new Date(Date.now() + 1000),
            },
          ],
        },
      },
      include: { issues: { orderBy: { createdAt: 'asc' } } },
    });
    ids.ticket = ticket.id;
    [ids.brakes, ids.wiring] = ticket.issues.map((i) => i.id);
    const entry = await db.knowledgeEntry.create({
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
        steps: { create: [{ position: 1, text: 'Bleed the lines' }] },
      },
    });
    ids.entry = entry.id;
    // The guide's vector is the brake issue's own, so only that issue matches it
    const vector = vectorLiteral(fakeVector(`soft brake pedal ${tag}`));
    await db.$executeRaw`
      INSERT INTO knowledge_entry_embeddings (entry_id, embedding, model, text_hash, updated_at)
      VALUES (${entry.id}::uuid, ${vector}::vector, 'fake-embed', repeat('a', 64), now())`;
  });

  beforeEach(async () => {
    provider.reply = reply;
    provider.failWith = null;
    await db.aiCall.deleteMany({});
    await db.aiProviderState.update({
      where: { id: 1 },
      data: { consecutiveFailures: 0, pausedUntil: null, trialUntil: null },
    });
  });

  afterAll(async () => {
    await db.repairTicket.delete({ where: { id: ids.ticket } });
    await db.knowledgeEntry.delete({ where: { id: ids.entry } });
    await db.issueCategory.delete({ where: { id: ids.category } });
    await db.vehicle.delete({ where: { id: ids.vehicle } });
    await db.garage.delete({ where: { id: ids.garage } });
    await db.$disconnect();
  });

  it('stores a known fix and a guess from one generation call', async () => {
    await queue.enqueue('SUGGEST', [ids.ticket]);
    expect((await list()).issues.map((i) => i.state)).toEqual([
      'PENDING',
      'PENDING',
    ]);
    const job = await queue.claim(['SUGGEST'], new Date(Date.now() + 1000));
    await service.runJob(job!);
    await queue.finish(job!);

    expect(provider.prompts).toHaveLength(1);
    const view = await list();
    expect(view.issues.map((i) => i.state)).toEqual(['READY', 'READY']);
    expect(view.issues[0].suggestion).toMatchObject({
      kind: 'KNOWN_FIX',
      matchBy: 'MEANING',
      matchPercent: 100,
      notes: ['Check the rear lines'],
      entry: { id: ids.entry, stepCount: 1 },
    });
  });

  it('goes out of date when the issue is reworded', async () => {
    await db.repairIssue.update({
      where: { id: ids.wiring },
      data: { description: `no power to the dash ${tag}` },
    });
    expect((await list()).issues[1]).toMatchObject({
      state: 'NONE',
      suggestion: null,
    });
    await queue.enqueue('SUGGEST', [ids.ticket]);
    expect((await list()).issues[1].state).toBe('STALE');
    await db.aiJob.deleteMany({ where: { repairTicketId: ids.ticket } });
  });

  it('keeps the matched fix when generation fails on a manual run', async () => {
    provider.failWith = new AiProviderError('down', { kind: 'DOWN' });
    await expect(
      service.suggest(ids.ticket, ids.brakes, admin as never, ability),
    ).rejects.toMatchObject({ response: { code: 'AI_UNAVAILABLE' } });
    const brakes = (await stored()).find((s) => s.repairIssueId === ids.brakes);
    expect(brakes).toMatchObject({ aiStatus: 'FAILED', trigger: 'MANUAL' });
    // The failed run holds no lease any more
    expect(
      await db.aiJob.count({
        where: { repairTicketId: ids.ticket, status: 'RUNNING' },
      }),
    ).toBe(0);
  });

  it('answers AI_BUSY while a run holds the ticket', async () => {
    const held = await queue.claimManual('SUGGEST', ids.ticket, admin.sub);
    await expect(
      service.suggest(ids.ticket, undefined, admin as never, ability),
    ).rejects.toMatchObject({ response: { code: 'AI_BUSY' } });
    await queue.finish(held!);
  });

  it('stamps shown once', async () => {
    const [row] = await stored();
    await service.shown(row.id, ability);
    const first = await db.aiIssueSuggestion.findUnique({
      where: { id: row.id },
    });
    await service.shown(row.id, ability);
    expect(first!.shownAt).not.toBeNull();
    expect(
      (await db.aiIssueSuggestion.findUnique({ where: { id: row.id } }))!
        .shownAt,
    ).toEqual(first!.shownAt);
  });

  it('shows nothing of the AI while the provider is unusable', async () => {
    provider.configured = false;
    const view = await list();
    provider.configured = true;
    expect(view.aiUsable).toBe(false);
    expect(view.issues.every((i) => i.suggestion === null)).toBe(true);
  });

  describe('Use this fix (AC-11)', () => {
    const accept = (suggestionId: string, entryId: string | null) =>
      db.$transaction((tx) =>
        acceptSuggestion(tx, {
          suggestionId,
          issueId: ids.brakes,
          entryId,
          embedModel: 'fake-embed',
          user: { sub: admin.sub, name: 'Chief', email: admin.email },
          now: new Date(),
        }),
      );
    const current = async () => {
      const row = await db.aiIssueSuggestion.findFirstOrThrow({
        where: { repairIssueId: ids.brakes, isCurrent: true },
      });
      return row;
    };

    it('refuses another fix, a guess and a stale suggestion with SUGGESTION_STALE', async () => {
      const row = await current();
      await expect(accept(row.id, ids.wiring)).rejects.toMatchObject({
        response: { code: 'SUGGESTION_STALE' },
      });
      await expect(accept(row.id, null)).rejects.toMatchObject({
        response: { code: 'SUGGESTION_STALE' },
      });
      await db.repairIssue.update({
        where: { id: ids.brakes },
        data: { description: `soft brake pedal, new words ${tag}` },
      });
      await expect(accept(row.id, ids.entry)).rejects.toMatchObject({
        response: { code: 'SUGGESTION_STALE' },
      });
      await db.repairIssue.update({
        where: { id: ids.brakes },
        data: { description: `soft brake pedal ${tag}` },
      });
    });

    it('stamps accepted with the accepter, once', async () => {
      const row = await current();
      await accept(row.id, ids.entry);
      const first = await db.aiIssueSuggestion.findUniqueOrThrow({
        where: { id: row.id },
      });
      expect(first).toMatchObject({
        acceptedByUserId: admin.sub,
        acceptedByName: 'Chief',
      });
      expect(first.acceptedAt).not.toBeNull();
      await accept(row.id, ids.entry);
      expect(
        (
          await db.aiIssueSuggestion.findUniqueOrThrow({
            where: { id: row.id },
          })
        ).acceptedAt,
      ).toEqual(first.acceptedAt);
    });
  });
});
