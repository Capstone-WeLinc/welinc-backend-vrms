import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import { PrismaPg } from '@prisma/adapter-pg';
import { FakeSettings } from '../../../settings/settings.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import { AiGateway } from '../ai-gateway.service';
import { AiPauseService } from '../ai-pause.service';
import { FakeAiProvider } from '../ai-provider.fake';
import { DraftsService } from './drafts.service';

// covers: spec 0042 AC-20. Needs AI_JOBS_DB_URL (a throwaway database).
const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('Draft with AI', () => {
  let db: PrismaClient;
  let provider: FakeAiProvider;
  let service: DraftsService;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const user = {
    sub: '00000000-0000-4000-8000-0000000000d1',
    email: 'editor@welinc.com',
    name: 'Editor',
    system: 'VRMS',
    roles: [],
  };
  const ids = {
    garage: '',
    vehicle: '',
    category: '',
    tickets: [] as string[],
    issues: [] as string[],
    noNote: '',
  };
  const everyone = buildAbility(
    randomUUID(),
    new Set(['ticket.view_all']),
    null,
  );
  const created: string[] = [];
  let taken = 0;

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
    // The editor's create path is spec 0044's; here it only stores a draft entry
    const editor = {
      create: async (dto: {
        name: string;
        categoryId: string;
        steps: string[];
      }) => {
        if (taken-- > 0) {
          throw Object.assign(new Error('dup'), {
            getResponse: () => ({ code: 'DUPLICATE_NAME' }),
          });
        }
        const e = await db.knowledgeEntry.create({
          data: {
            name: dto.name,
            nameKey: `${dto.name.toLowerCase()} ${tag}`,
            categoryId: dto.categoryId,
            status: 'DRAFT',
            symptoms: 'symptoms here',
            suggestedPriority: 'HIGH',
            createdByEmail: user.email,
            updatedByEmail: user.email,
            // Step sources match by step text, so keep the drafted steps
            steps: {
              create: dto.steps.map((text, i) => ({ position: i + 1, text })),
            },
          },
        });
        created.push(e.id);
        return { entry: { id: e.id } };
      },
    };
    service = new DraftsService(prisma, settings, ai, editor as never);
    ids.garage = (await db.garage.create({ data: { name: `DR ${tag}` } })).id;
    ids.vehicle = (
      await db.vehicle.create({ data: { plateNumber: `DR${tag}`, model: 'T' } })
    ).id;
    ids.category = (
      await db.issueCategory.create({
        data: {
          name: `DR ${tag}`,
          nameKey: `dr ${tag.toLowerCase()}`,
          sortOrder: -99,
        },
      })
    ).id;
    for (let i = 0; i < 3; i++) {
      const t = await db.repairTicket.create({
        data: {
          repairNumber: `DR-${tag}-${i}`,
          vehicleId: ids.vehicle,
          garageId: ids.garage,
          odometer: 1,
          repairStatus: 'CLOSED',
          closedAt: new Date(Date.now() - i * 86_400_000),
          repairParts: {
            create: [
              {
                description: 'Brake pad',
                unitCost: 10,
                quantity: 2,
                subtotal: 20,
              },
              ...(i === 0
                ? [
                    {
                      description: 'Odd bolt',
                      unitCost: 1,
                      quantity: 1,
                      subtotal: 1,
                    },
                  ]
                : []),
            ],
          },
          issues: {
            create: [
              {
                description: `squeal ${i}`,
                categoryId: ids.category,
                fixNoteChecked: `Replaced pads ${i}`,
                hoursSpent: i === 2 ? null : 1 + i,
              },
              ...(i === 0 ? [{ description: 'no note' }] : []),
            ],
          },
        },
        include: { issues: true },
      });
      ids.tickets.push(t.id);
      for (const issue of t.issues) {
        if (issue.fixNoteChecked) ids.issues.push(issue.id);
        else ids.noNote = issue.id;
      }
    }
  });

  beforeEach(() => {
    provider.configured = true;
    provider.reply = {
      name: `Squeal fix ${tag}`,
      category: 1,
      priority: 'HIGH',
      symptoms: 'Squeal when braking at low speed',
      steps: [{ text: 'Replace the pads', notes: [1, 2] }],
    };
  });

  afterAll(async () => {
    await db.aiDraft.deleteMany({
      where: { knowledgeEntryId: { in: created } },
    });
    await db.knowledgeEntry.deleteMany({ where: { id: { in: created } } });
    await db.repairTicket.deleteMany({ where: { id: { in: ids.tickets } } });
    await db.issueCategory.delete({ where: { id: ids.category } });
    await db.vehicle.delete({ where: { id: ids.vehicle } });
    await db.garage.delete({ where: { id: ids.garage } });
    await db.$disconnect();
  });

  it('answers 422 NO_FIX_NOTES with no checked note, and creates nothing', async () => {
    await expect(
      service.create([ids.noNote], user as never, {} as never),
    ).rejects.toMatchObject({ response: { code: 'NO_FIX_NOTES' } });
  });

  it('drafts from the checked notes, then answers 409 DRAFT_EXISTS for the same sources', async () => {
    taken = 1; // the first name is taken, so it becomes "(draft 2)"
    const out = await service.create(
      [...ids.issues, ids.noNote],
      user,
      {} as never,
    );
    expect(out.usedIssueIds.sort()).toEqual([...ids.issues].sort());
    expect(out.totalWithNotes).toBe(3);
    expect(provider.prompts.at(-1)).toContain('Replaced pads');
    const draft = await service.get(out.entryId, everyone);
    expect(draft.steps[0].sources.map((s) => s.repairNumber).sort()).toEqual(
      [`DR-${tag}-0`, `DR-${tag}-1`].sort(),
    );
    const change = await db.knowledgeEntryChange.findFirst({
      where: { entryId: out.entryId },
    });
    expect(JSON.stringify(change?.changes)).toContain('Drafted with AI');
    // Spec 0046, AC-24: a Chief limited to another garage sees no source tickets
    const other = buildAbility(randomUUID(), new Set(['ticket.view_all']), [
      randomUUID(),
    ]);
    const hidden = await service.get(out.entryId, other);
    expect(hidden.steps.flatMap((st) => st.sources)).toEqual([]);

    await expect(
      service.create(
        [ids.issues[0], ids.issues[1]],
        user as never,
        {} as never,
      ),
    ).rejects.toMatchObject({
      response: { code: 'DRAFT_EXISTS', entryId: out.entryId },
    });
  });

  it('answers 503 and creates nothing when the reply is not usable', async () => {
    await db.aiDraft.deleteMany({
      where: { knowledgeEntryId: { in: created } },
    });
    const before = created.length;
    provider.reply = { name: 'x' };
    await expect(
      service.create(ids.issues, user as never, {} as never),
    ).rejects.toMatchObject({ response: { code: 'AI_UNAVAILABLE' } });
    expect(created).toHaveLength(before);
  });
});
