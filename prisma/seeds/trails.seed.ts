import { Prisma, PrismaClient, RepairStatus } from '@prisma/client';
import { planSave } from '../../src/settings/settings-rules';
import { seedActor } from './shared-ids';
import { DAY, duringShopHours, pick, random } from './random';

// Spec 0032, AC-13 and AC-14: the change trails a year of real use leaves behind, by named VRMS
// admins: settings saves, lookup list edits, and notes on trucks the fleet sync never undoes.

const ADMIN = 'vrms.admin@welinc.com';
const ADMIN2 = 'vrms.admin2@welinc.com';
const ADMIN3 = 'vrms.admin3@welinc.com';

type SettingsSave = {
  daysAgo: number;
  by: string;
  changes: { key: string; value?: number | boolean; reset?: true }[];
  note: string;
};

/**
 * AC-13: saves played in order through the API's own `planSave`, so each row has the `before`,
 * `after` and action a real save writes. The settings that move seeded values (the due hours) are
 * left alone; Due soon and the email delay end back on their defaults, the upload limits stay.
 */
const SETTINGS_SAVES: SettingsSave[] = [
  {
    daysAgo: 330,
    by: ADMIN,
    changes: [{ key: 'uploads.max_file_mb', value: 15 }],
    note: 'Photos from the new Android phones at Sta. Rosa are over 10 MB.',
  },
  {
    daysAgo: 262,
    by: ADMIN2,
    changes: [{ key: 'tickets.odometer_jump_warn_km', value: 15000 }],
    note: 'Warn sooner: a typo of one extra digit slipped through twice this month.',
  },
  {
    daysAgo: 184,
    by: ADMIN,
    changes: [{ key: 'tickets.due_soon_hours', value: 12 }],
    note: 'Long Low jobs showed Due soon for a whole day.',
  },
  {
    daysAgo: 151,
    by: ADMIN3,
    changes: [{ key: 'tickets.due_soon_hours', reset: true }],
    note: '12 hours was too late to warn the driver and the dispatcher.',
  },
  {
    daysAgo: 44,
    by: ADMIN,
    changes: [{ key: 'notifications.email_delay_minutes', value: 5 }],
    note: 'Chiefs want the verification emails sooner.',
  },
  {
    daysAgo: 19,
    by: ADMIN2,
    changes: [{ key: 'notifications.email_delay_minutes', reset: true }],
    note: 'Mechanics were emailed about items they had already seen on the floor.',
  },
  {
    daysAgo: 9,
    by: ADMIN,
    changes: [{ key: 'uploads.max_vehicle_photos', value: 7 }],
    note: 'Heavy trucks need more angles for the body damage reports.',
  },
];

/**
 * Writes the settings trail and the values it leaves in force, after `seedSettings` cleared
 * them, and bumps `settings_state.version` so every replica reloads (AC-13).
 */
export async function seedSettingsTrail(
  tx: Prisma.TransactionClient,
  now: number,
) {
  const stored = new Map<string, unknown>();
  const rows: Prisma.SettingChangeCreateManyInput[] = [];
  for (const save of SETTINGS_SAVES) {
    const plan = planSave(save.changes, save.note, stored);
    const at = new Date(duringShopHours(now - save.daysAgo * DAY));
    const actor = seedActor(save.by);
    for (const c of plan.changes) {
      if (c.write === 'delete') stored.delete(c.key);
      else stored.set(c.key, c.write.value);
      if (!c.logged) continue;
      rows.push({
        key: c.key,
        before: c.before,
        after: c.after,
        action: c.action,
        actorUserId: actor.actorUserId,
        actorName: actor.actorName,
        actorEmail: save.by,
        note: plan.note,
        createdAt: at,
      });
    }
  }
  await tx.settingChange.createMany({ data: rows });
  const last = new Map<string, string>();
  for (const save of SETTINGS_SAVES)
    for (const c of save.changes) last.set(c.key, save.by);
  for (const [key, value] of stored) {
    await tx.appSetting.create({
      data: {
        key,
        value: value as Prisma.InputJsonValue,
        updatedByUserId: seedActor(last.get(key)!).actorUserId,
      },
    });
  }
  await tx.settingsState.update({
    where: { id: 1 },
    data: { version: { increment: 1 } },
  });
  console.log(
    `  Settings trail: ${rows.length} changes, ${stored.size} values left changed`,
  );
}

// ── Lookup lists (AC-14) ────────────────────────────────────────────────────

// Fixed ids, so a reseed replaces these rows instead of adding more. Lookup values are reference
// data the seed doesn't own: renames are history whose `after` is today's name
const seedId = (n: number) =>
  `5eed0032-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NEW_CORPORATION = {
  id: seedId(401),
  name: 'Calamba Agri Traders Inc',
};

type LookupEdit = {
  id: string;
  daysAgo: number;
  by: string;
  list: string;
  name: string;
  action: 'CREATE' | 'RENAME';
  before?: string;
};

const LOOKUP_EDITS: LookupEdit[] = [
  {
    id: seedId(501),
    daysAgo: 287,
    by: ADMIN2,
    list: 'vehicle_type',
    name: 'Tractor head',
    action: 'RENAME',
    before: 'Prime mover',
  },
  {
    id: seedId(502),
    daysAgo: 203,
    by: ADMIN,
    list: 'corporation',
    name: NEW_CORPORATION.name,
    action: 'CREATE',
  },
  {
    id: seedId(503),
    daysAgo: 118,
    by: ADMIN3,
    list: 'corporation',
    name: 'Metro Freight Corp',
    action: 'RENAME',
    before: 'Metro Freight Corporation',
  },
];

export async function seedLookupTrail(prisma: PrismaClient, now: number) {
  await prisma.lookupValueChange.deleteMany({
    where: { id: { in: LOOKUP_EDITS.map((e) => e.id) } },
  });
  const created = new Date(duringShopHours(now - 203 * DAY));
  const sortOrder =
    ((
      await prisma.lookupValue.aggregate({
        where: { list: 'corporation', id: { not: NEW_CORPORATION.id } },
        _max: { sortOrder: true },
      })
    )._max.sortOrder ?? 0) + 10;
  await prisma.lookupValue.upsert({
    where: { id: NEW_CORPORATION.id },
    create: {
      id: NEW_CORPORATION.id,
      list: 'corporation',
      name: NEW_CORPORATION.name,
      nameKey: NEW_CORPORATION.name.trim().toLowerCase(),
      sortOrder,
      createdAt: created,
    },
    update: {},
  });
  let written = 0;
  for (const edit of LOOKUP_EDITS) {
    const value = await prisma.lookupValue.findUnique({
      where: {
        list_nameKey: { list: edit.list, nameKey: edit.name.toLowerCase() },
      },
    });
    // A list someone changed by hand since: no history for a value that isn't there
    if (!value) continue;
    const actor = seedActor(edit.by);
    await prisma.lookupValueChange.create({
      data: {
        id: edit.id,
        lookupValueId: value.id,
        action: edit.action,
        before: edit.before
          ? { name: edit.before, isActive: true }
          : Prisma.JsonNull,
        after: { name: value.name, isActive: true },
        actorUserId: actor.actorUserId,
        actorName: actor.actorName,
        actorEmail: edit.by,
        createdAt: new Date(duringShopHours(now - edit.daysAgo * DAY)),
      },
    });
    written++;
  }
  console.log(`  Lookup trail: ${written} edits`);
}

// ── Truck notes (AC-14) ─────────────────────────────────────────────────────

/**
 * Two past odometer corrections, each linked to the ticket it came from. A note row is history
 * only: it never writes the truck, so the fleet sync has nothing to undo (AC-5a).
 */
export async function seedTruckNotes(prisma: PrismaClient, now: number) {
  const candidates = await prisma.repairTicket.findMany({
    where: {
      repairStatus: RepairStatus.CLOSED,
      createdAt: {
        gte: new Date(now - 270 * DAY),
        lte: new Date(now - 60 * DAY),
      },
    },
    select: {
      id: true,
      vehicleId: true,
      odometer: true,
      repairNumber: true,
      createdAt: true,
    },
    orderBy: { repairNumber: 'asc' },
  });
  const picked: typeof candidates = [];
  for (let i = 0; i < 2 && candidates.length; i++) {
    const t = pick(candidates.filter((c) => !picked.includes(c)));
    if (t && !picked.some((p) => p.vehicleId === t.vehicleId)) picked.push(t);
  }
  const actor = seedActor(ADMIN);
  for (const t of picked) {
    // An extra digit typed at intake, fixed on the ticket the same day
    const typed = t.odometer * 10 + Math.floor(random() * 10);
    await prisma.vehicleChange.create({
      data: {
        vehicleId: t.vehicleId,
        field: 'odometer',
        before: typed,
        after: t.odometer,
        actorUserId: actor.actorUserId,
        actorName: actor.actorName,
        actorEmail: ADMIN,
        note: `Odometer on ${t.repairNumber} was encoded as ${typed.toLocaleString('en-PH')}; the dash read ${t.odometer.toLocaleString('en-PH')}. Corrected on the ticket.`,
        repairTicketId: t.id,
        createdAt: new Date(+t.createdAt + 3 * 3_600_000),
      },
    });
  }
  console.log(`  Truck notes: ${picked.length} odometer corrections\n`);
}
