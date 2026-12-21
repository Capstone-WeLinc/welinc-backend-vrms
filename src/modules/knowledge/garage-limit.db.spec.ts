import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import type { PrismaService } from '../../shared/prisma.service';
import { loadUsage } from './knowledge-usage';
import { KnowledgeSuggestionsService } from './knowledge-suggestions.service';

// Spec 0046, AC-24: a Chief limited to one garage sees ticket rows of that garage only, in a
// guide's Usage and in the open suggestions; counts stay company wide. Needs AI_JOBS_DB_URL.
const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('Guide pages for a garage limited Chief (against PostgreSQL)', () => {
  let db: PrismaClient;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const me = randomUUID();
  const keys = new Set<PermissionKey>(['ticket.view_all', 'knowledge.edit']);
  const ids = {
    here: '',
    there: '',
    entry: '',
    category: '',
    mine: '',
    theirs: '',
    theirIssue: '',
  };

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    ids.here = (await db.garage.create({ data: { name: `GL ${tag} A` } })).id;
    ids.there = (await db.garage.create({ data: { name: `GL ${tag} B` } })).id;
    ids.category = (
      await db.issueCategory.create({
        data: {
          name: `GL ${tag}`,
          nameKey: `gl ${tag.toLowerCase()}`,
          sortOrder: -98,
        },
      })
    ).id;
    ids.entry = (
      await db.knowledgeEntry.create({
        data: {
          name: `GL ${tag}`,
          nameKey: `gl ${tag.toLowerCase()}`,
          categoryId: ids.category,
          status: 'ACTIVE',
          version: 1,
          symptoms: 'symptoms here',
          suggestedPriority: 'HIGH',
          createdByEmail: 'a@welinc.com',
          updatedByEmail: 'a@welinc.com',
        },
      })
    ).id;
    const ticket = async (garageId: string, n: number) => {
      const vehicle = await db.vehicle.create({
        data: { plateNumber: `GL${tag}${n}`, model: 'T', garageId },
      });
      return db.repairTicket.create({
        data: {
          repairNumber: `GL-${tag}-${n}`,
          vehicleId: vehicle.id,
          garageId,
          odometer: 1,
          repairStatus: 'CLOSED',
          closedAt: new Date(Date.now() - n * 3_600_000),
          issues: {
            create: [
              {
                description: `squeal ${n}`,
                categoryId: ids.category,
                knowledgeEntryId: ids.entry,
              },
            ],
          },
        },
        include: { issues: true },
      });
    };
    ids.mine = (await ticket(ids.here, 1)).id;
    const theirs = await ticket(ids.there, 2);
    ids.theirs = theirs.id;
    ids.theirIssue = theirs.issues[0].id;
    await db.knowledgeSuggestion.create({
      data: {
        kind: 'CHANGE',
        entryId: ids.entry,
        repairIssueId: ids.theirIssue,
        body: `GL ${tag} suggestion`,
        createdByEmail: 'm@welinc.com',
      },
    });
  });

  afterAll(async () => {
    await db.knowledgeSuggestion.deleteMany({ where: { entryId: ids.entry } });
    await db.repairTicket.deleteMany({
      where: { id: { in: [ids.mine, ids.theirs] } },
    });
    await db.vehicle.deleteMany({
      where: { plateNumber: { startsWith: `GL${tag}` } },
    });
    await db.knowledgeEntry.deleteMany({ where: { id: ids.entry } });
    await db.issueCategory.deleteMany({ where: { id: ids.category } });
    await db.garage.deleteMany({
      where: { id: { in: [ids.here, ids.there] } },
    });
    await db.$disconnect();
  });

  const limited = () => buildAbility(me, keys, [ids.here]);
  const everyone = () => buildAbility(me, keys, null);

  it('lists only the readable tickets in Usage, with the count company wide', async () => {
    const range = { from: null, to: null };
    const own = await loadUsage(db, ids.entry, '12m', range, limited());
    expect(own.repairs.rows.map((r) => r.number)).toEqual([`GL-${tag}-1`]);
    expect(own.repairs.count).toBe(2);

    const all = await loadUsage(db, ids.entry, '12m', range, everyone());
    expect(all.repairs.rows).toHaveLength(2);
  });

  it('shows an open suggestion source only when the ticket is readable', async () => {
    const service = new KnowledgeSuggestionsService(
      db as unknown as PrismaService,
      { get: () => 1000 } as never,
    );
    const mine = (await service.openSuggestions(limited())).find(
      (s) => s.entry?.id === ids.entry,
    );
    expect(mine).toMatchObject({ body: `GL ${tag} suggestion`, source: null });
    const all = (await service.openSuggestions(everyone())).find(
      (s) => s.entry?.id === ids.entry,
    );
    expect(all?.source).toMatchObject({ repairNumber: `GL-${tag}-2` });
  });
});
