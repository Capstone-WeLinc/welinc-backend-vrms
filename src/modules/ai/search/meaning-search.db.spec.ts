import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { FakeSettings } from '../../../settings/settings.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import { fuse } from '../../knowledge/knowledge-search.service';
import type { KnowledgeSearchService } from '../../knowledge/knowledge-search.service';
import { AiGateway } from '../ai-gateway.service';
import { AiPauseService } from '../ai-pause.service';
import { FakeAiProvider, fakeVector } from '../ai-provider.fake';
import { vectorLiteral } from '../embedding.service';
import { MeaningSearchService } from './meaning-search.service';

// covers: spec 0042 AC-18. The DB part needs AI_JOBS_DB_URL (a throwaway database).

describe('fuse', () => {
  it('scores 1 / (60 + place) over every list, summing where a result is in both', () => {
    const scores = fuse([
      ['a', 'b'],
      ['b', 'c'],
    ]);
    expect(scores.get('a')).toBeCloseTo(1 / 61);
    expect(scores.get('b')).toBeCloseTo(1 / 62 + 1 / 61);
    expect(scores.get('c')).toBeCloseTo(1 / 62);
  });

  it('takes the top 50 of each list', () => {
    const list = Array.from({ length: 60 }, (_, i) => `x${i}`);
    expect(fuse([list]).size).toBe(50);
  });
});

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('meaning list for the guide search', () => {
  let db: PrismaClient;
  let provider: FakeAiProvider;
  let service: MeaningSearchService;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const ids = { category: '', entry: '' };
  const typed = `rear brake squeal ${tag}`;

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
    service = new MeaningSearchService(prisma, settings, ai, {
      useMeaning: () => undefined,
    } as unknown as KnowledgeSearchService);
    ids.category = (
      await db.issueCategory.create({
        data: {
          name: `MS ${tag}`,
          nameKey: `ms ${tag.toLowerCase()}`,
          sortOrder: 99,
        },
      })
    ).id;
    ids.entry = (
      await db.knowledgeEntry.create({
        data: {
          name: `Squeal ${tag}`,
          nameKey: `squeal ${tag.toLowerCase()}`,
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
    await db.$executeRaw`
      INSERT INTO knowledge_entry_embeddings (entry_id, embedding, model, text_hash, updated_at)
      VALUES (${ids.entry}::uuid, ${vectorLiteral(fakeVector(typed))}::vector, 'fake-embed', repeat('a', 64), now())`;
  });

  afterAll(async () => {
    await db.knowledgeEntry.delete({ where: { id: ids.entry } });
    await db.issueCategory.delete({ where: { id: ids.category } });
    await db.$disconnect();
  });

  it('finds the guide by meaning and embeds a repeated text once', async () => {
    provider.embedCalls.length = 0;
    expect(await service.guides({ text: typed, issueId: null })).toContain(
      ids.entry,
    );
    await service.guides({ text: typed, issueId: null });
    expect(provider.embedCalls).toHaveLength(1);
  });

  it('answers null (words only) when the provider is not usable or fails', async () => {
    provider.configured = false;
    expect(await service.guides({ text: typed, issueId: null })).toBeNull();
    provider.configured = true;
    expect(
      await service.guides({ text: 'a different text here', issueId: null }),
    ).not.toBeUndefined();
  });
});
