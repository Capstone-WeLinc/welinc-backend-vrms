import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

// covers: spec 0046 AC-25 (migration backfill from active leads' home garages, and FK cascades).
// Needs AI_JOBS_DB_URL (a throwaway database); skipped otherwise.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

const MIGRATION_PATH = join(
  __dirname,
  '../../../prisma/migrations/20261212000000_person_garages/migration.sql',
);

function readBackfillSql(): string {
  const sql = readFileSync(MIGRATION_PATH, 'utf8');
  const match = /INSERT INTO "person_garages"[\s\S]*?;/.exec(sql);
  if (!match) {
    throw new Error('Backfill INSERT statement not found in migration.sql');
  }
  return match[0];
}

suite(
  'person_garages migration backfill and cascade (spec 0046, AC-25)',
  () => {
    let db: PrismaClient;
    const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
    const garages = {
      main: '',
      drop: '',
    };
    const users = {
      activeLead: randomUUID(),
      regularCrew: randomUUID(),
      inactiveLead: randomUUID(),
      unhomedLead: randomUUID(),
      leftVrmsLead: randomUUID(),
      cascadeTarget: randomUUID(),
    };

    beforeAll(async () => {
      db = new PrismaClient({
        adapter: new PrismaPg({ connectionString: url }),
      });
      garages.main = (
        await db.garage.create({ data: { name: `PG MAIN ${tag}` } })
      ).id;
      garages.drop = (
        await db.garage.create({ data: { name: `PG DROP ${tag}` } })
      ).id;

      const people = [
        users.activeLead,
        users.regularCrew,
        users.inactiveLead,
        users.unhomedLead,
        users.cascadeTarget,
      ];
      for (const [index, authUserId] of people.entries()) {
        await db.vrmsPerson.create({
          data: {
            authUserId,
            name: `Test Member ${tag} ${index}`,
            email: `pg.${tag.toLowerCase()}.${index}@welinc.com`,
            roles: ['CHIEF_MECHANIC'],
            temporaryRoles: [],
            isActive: true,
            deleted: false,
          },
        });
      }

      await db.mechanic.createMany({
        data: [
          {
            authUserId: users.activeLead,
            name: `Active Lead ${tag}`,
            isLead: true,
            isActive: true,
            garageId: garages.main,
          },
          {
            authUserId: users.regularCrew,
            name: `Regular Crew ${tag}`,
            isLead: false,
            isActive: true,
            garageId: garages.main,
          },
          {
            authUserId: users.inactiveLead,
            name: `Inactive Lead ${tag}`,
            isLead: true,
            isActive: false,
            garageId: garages.main,
          },
          {
            authUserId: users.unhomedLead,
            name: `Unhomed Lead ${tag}`,
            isLead: true,
            isActive: true,
            garageId: null,
          },
          {
            authUserId: users.leftVrmsLead,
            name: `Former Lead ${tag}`,
            isLead: true,
            isActive: true,
            garageId: garages.main,
          },
        ],
      });
    });

    afterAll(async () => {
      const allUsers = Object.values(users);
      await db.personGarage.deleteMany({
        where: { authUserId: { in: allUsers } },
      });
      await db.mechanic.deleteMany({
        where: { authUserId: { in: allUsers } },
      });
      await db.vrmsPerson.deleteMany({
        where: { authUserId: { in: allUsers } },
      });
      await db.garage.deleteMany({
        where: { id: { in: [garages.main, garages.drop].filter(Boolean) } },
      });
      await db.$disconnect();
    });

    it('backfills only active leads with a home garage who are in vrms_people (AC-25)', async () => {
      const backfillSql = readBackfillSql();
      await db.$executeRawUnsafe(backfillSql);

      const rows = await db.personGarage.findMany({
        where: {
          authUserId: {
            in: [
              users.activeLead,
              users.regularCrew,
              users.inactiveLead,
              users.unhomedLead,
              users.leftVrmsLead,
            ],
          },
        },
        select: { authUserId: true, garageId: true },
      });

      expect(rows).toEqual([
        { authUserId: users.activeLead, garageId: garages.main },
      ]);
    });

    it('cascades deletes when a garage or a vrms_people row is removed', async () => {
      await db.personGarage.createMany({
        data: [
          { authUserId: users.cascadeTarget, garageId: garages.main },
          { authUserId: users.cascadeTarget, garageId: garages.drop },
        ],
      });

      await db.garage.delete({ where: { id: garages.drop } });
      const afterGarageDelete = await db.personGarage.findMany({
        where: { authUserId: users.cascadeTarget },
        select: { garageId: true },
      });
      expect(afterGarageDelete).toEqual([{ garageId: garages.main }]);

      await db.vrmsPerson.delete({
        where: { authUserId: users.cascadeTarget },
      });
      const afterPersonDelete = await db.personGarage.findMany({
        where: { authUserId: users.cascadeTarget },
      });
      expect(afterPersonDelete).toEqual([]);
    });
  },
);
