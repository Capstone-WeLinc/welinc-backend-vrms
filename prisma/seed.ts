import 'dotenv/config';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';

import { seedGarages } from './seeds/garages.seed';
import { seedMechanics } from './seeds/mechanics.seed';
import { seedVehicles } from './seeds/vehicles.seed';
import { seedDrivers } from './seeds/drivers.seed';
import { seedRepairs } from './seeds/repairs.seed';
import { seedKnowledge } from './seeds/knowledge.seed';
import { seedPermissions } from './seeds/permissions.seed';
import { seedSettings } from './seeds/settings.seed';
import { seedNotifications } from './seeds/notifications.seed';
import {
  seedMechanicHomeGarages,
  seedPersonGarages,
} from './seeds/person-garages.seed';
import { SEED, setStoryNow, storyNow } from './seeds/random';
import {
  fleetFacts,
  linkedTrucks,
  NO_FLEET,
  SMALL_FLEET,
  smallFleet,
} from './seeds/fleet';
import { syncDirectory } from './seeds/directory-sync';
import { seedPhotos } from './seeds/photos.seed';
import { seedGarageMoves } from './seeds/garage-moves.seed';
import { seedTransfers } from './seeds/transfers.seed';
import { seedTicketViews } from './seeds/views.seed';
import { seedReferralPhotos } from './seeds/referral-photos.seed';
import { seedOpenTicketsToVmms } from './seeds/open-tickets-vmms.seed';
import { seedReports } from './seeds/reports.seed';
import { embedIssues } from './seeds/ai.seed';
import { seedAiSuggestions } from './seeds/ai-suggestions.seed';
import { seedTimeLog } from './seeds/time-log.seed';
import { seedHolds } from './seeds/holds.seed';
import { seedParts } from './seeds/parts.seed';
import { seedDueResults } from './seeds/due-results.seed';
import {
  seedKnownFixes,
  seedKnownFixesReference,
} from './seeds/known-fixes.seed';
import {
  referralPlans,
  seedExpedites,
  seedReferrals,
} from './seeds/integrations.seed';
import { seedSlice2 } from './seeds/slice2.seed';
import { seedOutsourcing } from './seeds/outsourcing.seed';
import { shopsAtSeedTime } from './seeds/outside-shops';
import {
  seedLookupTrail,
  seedSettingsTrail,
  seedTruckNotes,
} from './seeds/trails.seed';
import { FLEET_ACTOR } from '../src/modules/integrations/fleet/fleet-apply';
import { referenceProblem, seedGuard } from './seeds/guard';

const pool = new pg.Pool({
  connectionString: process.env['DATABASE_URL'],
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function cleanDatabase(prisma: PrismaClient) {
  console.log('Cleaning database...');
  // Spec 0041: subscriptions first, then the saved reports they follow
  await prisma.reportSubscription.deleteMany({});
  await prisma.savedReport.deleteMany({});
  await prisma.notification.deleteMany({});
  await prisma.notificationPreference.deleteMany({});
  // Spec 0054, AC-14: every demo login sees the first time help again after a reseed
  await prisma.helpProgress.deleteMany({});
  // Spec 0029's rows point at tickets and trucks, so they go first (local test runs leave some)
  await prisma.delivery.deleteMany({});
  // Spec 0029 (child 0005): the slice 2 rows hold the tickets, trucks and categories
  await prisma.retirementRequest.deleteMany({});
  await prisma.repeatAlert.deleteMany({});
  await prisma.registerRequest.deleteMany({});
  await prisma.expediteRequest.deleteMany({});
  // Spec 0052: a ticket's VMMS photos point at the referral's copies, and those at the referral
  await prisma.attachment.deleteMany({
    where: { referralPhotoId: { not: null } },
  });
  await prisma.referralPhoto.deleteMany({});
  await prisma.referral.deleteMany({});
  await prisma.knowledgeSuggestion.deleteMany({});
  await prisma.knowledgeEntryChange.deleteMany({});
  // Audit rows first: the database refuses to delete a ticket that still has them (spec 0010, AC-8).
  // audit_logs is append only (spec 0021, AC-14): its triggers are switched off for this dev reset
  // only, as the table owner, and always switched back on.
  await prisma.$executeRawUnsafe('ALTER TABLE audit_logs DISABLE TRIGGER USER');
  try {
    await prisma.auditLog.deleteMany({});
  } finally {
    await prisma.$executeRawUnsafe(
      'ALTER TABLE audit_logs ENABLE TRIGGER USER',
    );
  }
  // Spec 0017: attachment rows block a ticket delete too. Their blobs become orphans, which the
  // nightly sweep removes after 24 hours; the seed's own photos are written again at the same keys
  // (spec 0032, AC-18).
  await prisma.ticketView.deleteMany({});
  await prisma.transferRequest.deleteMany({});
  await prisma.attachment.deleteMany({});
  // Spec 0038: shop jobs go with their ticket; explicit, so the order reads plainly
  await prisma.outsourcedJob.deleteMany({});
  // Spec 0039
  await prisma.timeEntry.deleteMany({});
  await prisma.ticketAssignment.deleteMany({});
  await prisma.repairPart.deleteMany({});
  await prisma.repairIssue.deleteMany({});
  await prisma.repairTicket.deleteMany({});
  // Steps and parts go with their entry; the issue categories belong to the migration and stay
  await prisma.knowledgeEntry.deleteMany({});
  await prisma.aiCall.deleteMany({});
  await prisma.driver.deleteMany({});
  await prisma.mechanic.deleteMany({});
  // Spec 0032, AC-5 and AC-14: trucks and garages belong to VMMS and stay. Only the change rows
  // the seed or the app wrote go; the fleet sync's own rows (actor VMMS) stay with their truck
  await prisma.vehicleChange.deleteMany({
    where: { OR: [{ actorName: null }, { actorName: { not: FLEET_ACTOR } }] },
  });
  console.log('Database cleaned successfully!\n');
}

/**
 * AC-5: trucks from before the fleet link (no VMMS id) that have no tickets left go once the
 * tickets are gone, with their change rows. Linked trucks are never touched.
 */
async function removeLegacyTrucks(prisma: PrismaClient) {
  const legacy = await prisma.vehicle.findMany({
    where: { vmmsVehicleId: null, repairTickets: { none: {} } },
    select: { id: true },
  });
  if (!legacy.length) return;
  const ids = legacy.map((v) => v.id);
  await prisma.$transaction([
    prisma.vehicleChange.deleteMany({ where: { vehicleId: { in: ids } } }),
    prisma.vehicle.deleteMany({ where: { id: { in: ids } } }),
  ]);
  console.log(`Removed ${ids.length} trucks from before the fleet link\n`);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * `npm run seed -- --reference` (spec 0008, AC-15): garages, vehicles, the knowledge base and the
 * settings defaults, no people and no tickets, into an empty database only. Production runs this.
 * One transaction: a failure part way leaves nothing behind, so a rerun works.
 */
async function seedReference() {
  const problem = await prisma.$transaction(
    async (tx) => {
      // Counted inside the transaction, so two runs at once can't both see an empty database
      const found = referenceProblem({
        garages: await tx.garage.count(),
        vehicles: await tx.vehicle.count(),
        knowledgeEntries: await tx.knowledgeEntry.count(),
      });
      if (found) return found;

      console.log('Seeding reference data only (no people, no tickets)...\n');
      await seedGarages(tx);
      await seedVehicles(tx);
      await seedKnowledge(tx, Date.now(), { reference: true });
      await seedKnownFixesReference(tx, Date.now());
      await seedSettings(tx);
      return null;
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      // A cold hosted server is slow; the default 5 seconds is too short for 70 vehicles
      timeout: 120_000,
      maxWait: 30_000,
    },
  );
  if (problem) fail(problem);
  console.log('Reference data seeded.');
}

async function main() {
  // AC-13: decided before the first query
  const decision = seedGuard({
    nodeEnv: process.env['NODE_ENV'],
    seedAllow: process.env['SEED_ALLOW'],
    args: process.argv.slice(2),
  });
  if (!decision.ok) fail(decision.message);
  if (decision.mode === 'reference') return seedReference();

  console.log(
    `Seeding database with SEED=${SEED} (the same SEED rebuilds the same story, dated from today)...\n`,
  );
  // One clock for every module, so "today" is the same instant everywhere. Outside shop hours it
  // is the last shop close (spec 0032, AC-7)
  const now = storyNow(Date.now());
  setStoryNow(now);

  // AC-5: checked before the first write, so a database with no linked trucks is left as it was
  const trucks = await linkedTrucks(prisma);
  if (!trucks.length) fail(NO_FLEET);
  if (trucks.length < SMALL_FLEET)
    console.warn(`Warning: ${smallFleet(trucks.length)}\n`);

  // Spec 0038, AC-8: VMMS's outside shops when route 8 answers, else the seed's own five shops
  const { shops, fromVmms } = await shopsAtSeedTime();

  await cleanDatabase(prisma);
  await removeLegacyTrucks(prisma);
  await seedMechanics(prisma);
  const vehicles = fleetFacts(trucks);
  const drivers = await seedDrivers(prisma);
  const { entries, categoryId } = await seedKnowledge(prisma, now);
  const { opened, showcase, handoffs } = await seedRepairs(prisma, {
    now,
    clock: Date.now(),
    vehicles,
    drivers,
    entries,
    categoryId,
    referrals: referralPlans(vehicles, now),
  });
  // AC-16: referrals and expedites, with the proposal's fixed ids
  await seedReferrals(prisma, now, vehicles, opened);
  await seedExpedites(prisma, now);
  // Spec 0034, AC-12: one waiting, one approved and one rejected handoff request
  await seedTransfers(prisma, now, showcase, handoffs);
  // Spec 0037, AC-15: what the Chief and the Admin opened before, some changed since
  await seedTicketViews(prisma, now);
  await seedPermissions(prisma);
  // AC-13: the defaults, then the year's saves on top, in one transaction (one version bump seen)
  await prisma.$transaction(async (tx) => {
    await seedSettings(tx);
    await seedSettingsTrail(tx, now);
  });
  // AC-14: lookup edits and truck notes
  await seedLookupTrail(prisma, now);
  await seedTruckNotes(prisma, now);
  // AC-18: last of the story's draws, so adding photos changed nothing before it
  await seedPhotos(prisma, now);
  // Spec 0029 (child 0005): repeat repairs, retirement requests and register requests. After the
  // photos, so its draws change nothing before it
  await seedSlice2(prisma, now);
  // Spec 0038, AC-8: outsourced history in every job state, on its own draws, after the story
  console.log(
    `Seeding outside shop jobs (${fromVmms ? "VMMS's shops" : "the seed's own shops"})...`,
  );
  await seedOutsourcing(prisma, now, shops);
  // Realistic on time and overdue figures, once every date is written and before they're read
  await seedDueResults(
    prisma,
    now,
    new Set(showcase.filter((s) => s.state === 'LATE').map((s) => s.ticketId)),
  );
  // Spec 0041, AC-43: saved reports, subscriptions and the export trail, after the story's tickets
  await seedReports(prisma, now);
  // AC-12: the bell's recipients come from vrms_people, which the directory sync fills
  await syncDirectory();
  // Spec 0046, AC-28: after the sync (rows need vrms_people), before the bell, which reads them
  await seedPersonGarages(prisma);
  // Spec 0046, AC-28: lent mechanics and moved tickets, before the bell reads the tickets
  await seedGarageMoves(prisma, now);
  // Spec 0048 (task 10): give remaining active assignable mechanics a home garage (supervisors
  // from directory sync, multi-system chiefs and state accounts)
  await seedMechanicHomeGarages(prisma);
  await seedNotifications(prisma, now);
  // Spec 0044, AC-4: after every other draw, so nothing before it moves
  await seedKnownFixes(prisma, now);
  // Spec 0042: after the known fixes, whose offers it upserts onto
  await seedAiSuggestions(prisma, now);
  // Spec 0039, AC-33: last of all draws. Running clocks count from the real clock, not the story's
  await seedTimeLog(prisma, now, Date.now());
  // Spec 0049, AC-27: a hold row for every hold the story tells; no draws, so it can come last
  await seedHolds(prisma, now);
  // Spec 0051, AC-33 and AC-34: the Parts list and its links, over every part line written above
  await seedParts(prisma);
  // Spec 0052, AC-36: the VMMS inspection photos; no draws either
  await seedReferralPhotos(prisma);
  // Last: every open ticket is queued to VMMS so its truck shows Under Repair there too
  await seedOpenTicketsToVmms(prisma);
  embedIssues();

  console.log('Database seeded successfully!');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(
    'VRMS logins (accounts live in welinc-auth; run its seed too). Every seed account is in docs/integration/seed-accounts.md:',
  );
  console.log(
    '  Admin          → vrms.admin@welinc.com    password: admin1234',
  );
  console.log(
    '  Chief Mechanic → vrms.chief@welinc.com    password: chief1234',
  );
  console.log(
    '  Mechanic       → mech.juan@welinc.com     password: mechanic1234',
  );
  console.log(
    '  Two systems    → multi.chief@welinc.com   password: chief1234',
  );
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
}

main()
  .catch((e) => {
    console.error('Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
    // Exit even if a module the directory sync started left a timer or connection open.
    process.exit();
  });
