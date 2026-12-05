import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { FakeSettings } from '../../../settings/settings.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import { OutcomesService, rate } from './outcomes.service';

// covers: spec 0042 AC-26. The DB part needs AI_JOBS_DB_URL (a throwaway database); skipped otherwise.

describe('rate', () => {
  it('is a whole percent, or null with nothing shown', () => {
    expect(rate(32, 50)).toBe(64);
    expect(rate(0, 0)).toBeNull();
  });
});

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('AI outcomes', () => {
  let db: PrismaClient;
  let service: OutcomesService;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const ids = {
    garage: '',
    vehicle: '',
    category: '',
    entry: '',
    ticket: '',
    issues: [] as string[],
  };
  const now = new Date('2026-12-06T12:00:00Z');
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    service = new OutcomesService(
      db as unknown as PrismaService,
      new FakeSettings(),
    );
    ids.garage = (await db.garage.create({ data: { name: `OUT ${tag}` } })).id;
    ids.vehicle = (
      await db.vehicle.create({ data: { plateNumber: `U${tag}`, model: 'T' } })
    ).id;
    ids.category = (
      await db.issueCategory.create({
        data: {
          name: `OUT ${tag}`,
          nameKey: `out ${tag.toLowerCase()}`,
          sortOrder: 99,
        },
      })
    ).id;
    ids.entry = (
      await db.knowledgeEntry.create({
        data: {
          name: `Out fix ${tag}`,
          nameKey: `out fix ${tag.toLowerCase()}`,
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
    const t = await db.repairTicket.create({
      data: {
        repairNumber: `OUT-${tag}`,
        vehicleId: ids.vehicle,
        garageId: ids.garage,
        odometer: 1,
        issues: {
          create: ['a', 'b', 'c', 'd'].map((x, i) => ({
            description: `${x} ${tag}`,
            createdAt: new Date(Date.now() + i * 1000),
          })),
        },
      },
      include: { issues: { orderBy: { createdAt: 'asc' } } },
    });
    ids.ticket = t.id;
    ids.issues = t.issues.map((i) => i.id);
    const base = {
      repairTicketId: ids.ticket,
      kind: 'KNOWN_FIX' as const,
      knowledgeEntryId: ids.entry,
      aiStatus: 'READY' as const,
      inputHash: 'a'.repeat(64),
      embedModel: 'm',
      trigger: 'BACKGROUND' as const,
    };
    // shown and used (meaning), shown not used, linked (never counted), shown outside the period
    await db.aiIssueSuggestion.createMany({
      data: [
        {
          ...base,
          repairIssueId: ids.issues[0],
          matchBy: 'MEANING',
          shownAt: ago(5),
          acceptedAt: ago(5),
        },
        {
          ...base,
          repairIssueId: ids.issues[1],
          matchBy: 'MEANING',
          shownAt: ago(4),
        },
        {
          ...base,
          repairIssueId: ids.issues[2],
          matchBy: 'LINKED',
          shownAt: ago(3),
          acceptedAt: ago(3),
        },
        {
          ...base,
          repairIssueId: ids.issues[3],
          matchBy: 'MEANING',
          shownAt: ago(200),
        },
      ],
    });
    // The used issue got a repeat repair later
    await db.repairIssue.update({
      where: { id: ids.issues[1] },
      data: { repeatOfIssueId: ids.issues[0] },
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

  it('counts shown by meaning in the period, used among them, never linked ones', async () => {
    const out = await service.outcomes({}, now);
    expect(out.headline).toEqual({ usedRate: 50, shown: 2, used: 1 });
    expect(out.details.repeatAfterUseRate).toBe(100);
    expect(out.details.topFixes).toContainEqual({
      entryId: ids.entry,
      name: `Out fix ${tag}`,
      shown: 2,
      used: 1,
    });
  });

  it('takes the period from and to, and says when the call log is shorter', async () => {
    const wide = await service.outcomes(
      { from: ago(300).toISOString(), to: now.toISOString() },
      now,
    );
    expect(wide.headline.shown).toBe(3);
    expect(wide.details.calls.coversPeriod).toBe(false);
    await expect(
      service.outcomes(
        { from: now.toISOString(), to: ago(1).toISOString() },
        now,
      ),
    ).rejects.toThrow('from is after to');
  });
});
