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
  const fx = { garage: '', vehicle: '', ticket: '', i1: '', i2: '', i3: '' };
  const text3 = `unrelated coolant leak ${tag}`;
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
    const r = await db.$queryRawUnsafe<Record<string, string>[]>(
      `WITH g AS (INSERT INTO garages (id, name, updated_at) VALUES (gen_random_uuid(), 'MS ${tag}', now()) RETURNING id),
        v AS (INSERT INTO vehicles (id, plate_number, model, updated_at) VALUES (gen_random_uuid(), 'MS${tag}', 'T', now()) RETURNING id),
        t AS (INSERT INTO repair_tickets (id, repair_number, vehicle_id, garage_id, odometer, updated_at)
          SELECT gen_random_uuid(), 'MS-${tag}', v.id, g.id, 1, now() FROM v, g RETURNING id),
        i AS (INSERT INTO repair_issues (id, repair_ticket_id, description, category_id, updated_at)
          SELECT gen_random_uuid(), t.id, d, '${ids.category}'::uuid, now() FROM t, unnest(ARRAY['${typed}', '${typed}', '${text3}']) d RETURNING id, description)
       SELECT g.id::text AS g, v.id::text AS v, t.id::text AS t,
         (SELECT min(id::text) FROM i WHERE description = '${typed}') AS i1,
         (SELECT max(id::text) FROM i WHERE description = '${typed}') AS i2,
         (SELECT id::text FROM i WHERE description = '${text3}') AS i3 FROM g, v, t`,
    );
    Object.assign(fx, {
      garage: r[0].g,
      vehicle: r[0].v,
      ticket: r[0].t,
      i1: r[0].i1,
      i2: r[0].i2,
      i3: r[0].i3,
    });
    for (const [id, text] of [
      [fx.i1, typed],
      [fx.i2, typed],
      [fx.i3, text3],
    ])
      await db.$executeRaw`
        INSERT INTO issue_embeddings (issue_id, embedding, model, text_hash, updated_at)
        VALUES (${id}::uuid, ${vectorLiteral(fakeVector(text))}::vector, 'fake-embed', repeat('b', 64), now())`;
  });

  afterAll(async () => {
    await db.repairTicket.delete({ where: { id: fx.ticket } });
    await db.vehicle.delete({ where: { id: fx.vehicle } });
    await db.garage.delete({ where: { id: fx.garage } });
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

  it('finds a ticket by the meaning of its issues, and pairs issues by meaning', async () => {
    expect(await service.tickets(typed)).toContain(fx.ticket);
    const out = await service.issuePairs([fx.i1, fx.i2, fx.i3]);
    expect(out?.pairs).toEqual([
      { a: [fx.i1, fx.i2].sort()[0], b: [fx.i1, fx.i2].sort()[1] },
    ]);
    expect([...(out?.embedded ?? [])].sort()).toEqual(
      [fx.i1, fx.i2, fx.i3].sort(),
    );
    provider.configured = false;
    expect(await service.tickets(typed)).toBeNull();
    expect(await service.issuePairs([fx.i1])).toBeNull();
    provider.configured = true;
  });
});
