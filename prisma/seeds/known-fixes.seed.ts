import { FixFeedbackReason, Prisma, StepOrigin } from '@prisma/client';
import {
  CONTENT_INCLUDE,
  contentFromEntry,
  refreshSearch,
  type EntryContent,
} from '../../src/modules/knowledge/knowledge-content';
import { matchRepeat } from '../../src/modules/knowledge/repeat-matcher';
import { PROBLEMS } from './catalog';
import { randomUUID as uuid } from 'node:crypto';
import { DAY, HOUR, between, chance, int, pick, shuffle } from './random';
import { CHIEF, NAMED_MECHANICS, seedActor, VRMS_ADMIN } from './shared-ids';

// Spec 0044, AC-4: components, search words, versions, Applies to, offers, feedback, ticket
// changes and the repeat links, laid over the knowledge base and tickets the other seeds wrote.
// It runs after them with its own draws, so nothing before it moves.

type Db = Prisma.TransactionClient;

const COMPONENTS: Record<string, string[]> = {
  Brakes: [
    'Brake pads',
    'Rotors and drums',
    'Air dryer',
    'Slack adjuster',
    'Brake chamber',
  ],
  Engine: [
    'Fuel system',
    'Injectors',
    'Glow plugs',
    'Valve cover',
    'Turbocharger',
  ],
  Electrical: [
    'Battery',
    'Alternator',
    'Starter motor',
    'Lights and fuses',
    'Wiring harness',
  ],
  Cooling: ['Radiator', 'Hoses', 'Water pump', 'Fan clutch'],
  Suspension: [
    'Leaf springs',
    'Shock absorbers',
    'Steering linkage',
    'Bushings',
  ],
  Transmission: ['Clutch', 'Gearbox', 'Driveshaft', 'Rear axle seals'],
  General: ['Tires', 'Aircon', 'Body and cab'],
};

/** The component of each fix, by its catalog key. About a fifth stay without one. */
const COMPONENT_OF: Record<string, string> = {
  'brake-pads': 'Brake pads',
  'rotor-warp': 'Rotors and drums',
  'oil-leak': 'Valve cover',
  'fuel-filter': 'Fuel system',
  'glow-plug': 'Glow plugs',
  injector: 'Injectors',
  battery: 'Battery',
  alternator: 'Alternator',
  starter: 'Starter motor',
  lights: 'Lights and fuses',
  'leaf-spring': 'Leaf springs',
  shocks: 'Shock absorbers',
  'tie-rod': 'Steering linkage',
  'radiator-hose': 'Hoses',
  'water-pump': 'Water pump',
  'radiator-clog': 'Radiator',
  'clutch-disc': 'Clutch',
  'clutch-hydraulic': 'Clutch',
};

const SYNONYMS = [
  ['preno', 'brakes', 'brake'],
  ['aircon', 'a/c', 'airconditioning'],
  ['squeal', 'squeak', 'screech'],
  ['makina', 'engine', 'motor'],
  ['gulong', 'tire', 'tyre'],
  ['ilaw', 'light', 'lamp', 'bulb'],
  ['baterya', 'battery'],
  ['langis', 'oil'],
  ['init', 'overheat', 'overheating'],
];

const NOTES = [
  'First version',
  'Added the torque check and a road test before release',
  'Reworded the middle steps after mechanics asked what "to spec" meant',
  'Part numbers and quantities added to the parts list',
];

const MONTHS = 30 * DAY;

export async function seedKnownFixes(prisma: Db, now: number) {
  console.log('Laying the known fix data over the seeded tickets...');
  const categories = await prisma.issueCategory.findMany();
  const categoryId = new Map(categories.map((c) => [c.name, c.id]));

  // ── Components ──────────────────────────────────────────────────────────
  const componentId = new Map<string, string>();
  for (const [category, names] of Object.entries(COMPONENTS)) {
    const cat = categoryId.get(category);
    if (!cat) continue;
    for (const [i, name] of names.entries()) {
      const row = await prisma.knowledgeComponent.upsert({
        where: {
          categoryId_nameKey: { categoryId: cat, nameKey: name.toLowerCase() },
        },
        create: {
          categoryId: cat,
          name,
          nameKey: name.toLowerCase(),
          sortOrder: i,
        },
        update: {},
      });
      componentId.set(`${category}|${name}`, row.id);
    }
  }

  // ── Search words ────────────────────────────────────────────────────────
  await prisma.knowledgeSynonymGroup.createMany({
    data: SYNONYMS.map((words) => ({
      words,
      createdByEmail: CHIEF.email,
      updatedByEmail: CHIEF.email,
    })),
    skipDuplicates: true,
  });

  // ── Fix by catalog key ─────────────────────────────────────────────────
  const entries = await prisma.knowledgeEntry.findMany({
    include: { category: { select: { name: true } } },
  });
  const byName = new Map(entries.map((e) => [e.name, e]));
  const keyed = PROBLEMS.flatMap((p) => {
    const e = p.entry ? byName.get(p.entry.name) : undefined;
    return e ? [{ key: p.key, problem: p, entry: e }] : [];
  });
  const published = keyed.filter((k) => k.entry.status !== 'DRAFT');

  for (const k of keyed) {
    const component = COMPONENT_OF[k.key];
    if (!component) continue;
    const id = componentId.get(`${k.entry.category.name}|${component}`);
    if (id) {
      await prisma.knowledgeEntry.update({
        where: { id: k.entry.id },
        data: { componentId: id },
      });
    }
  }

  // ── Part lines: quantity, part numbers and the estimated unit cost ─────
  for (const k of keyed) {
    const lines = await prisma.knowledgeEntryPart.findMany({
      where: { entryId: k.entry.id },
      orderBy: { position: 'asc' },
    });
    for (const line of lines) {
      const spec = k.problem.parts.find(
        (p) => p.name.toLowerCase() === line.name.toLowerCase(),
      );
      await prisma.knowledgeEntryPart.update({
        where: { id: line.id },
        data: {
          quantity: spec?.qty ? spec.qty[0] : 1,
          partNumber: chance(0.5)
            ? `${line.name.slice(0, 2).toUpperCase()}-${int(1000, 9999)}`
            : null,
          estimatedUnitCost: spec
            ? Math.round((spec.price[0] + spec.price[1]) / 2 / 10) * 10
            : null,
        },
      });
    }
  }

  // ── Applies to: truck models on about 40%, and three pinned trucks ─────
  const vehicles = await prisma.vehicle.findMany({
    where: { deletedAt: null },
    select: {
      id: true,
      plateNumber: true,
      make: true,
      model: true,
      isActive: true,
    },
  });
  const modelPairs = [
    ...new Map(
      vehicles
        .filter((v) => v.model)
        .map((v) => [
          `${v.make ?? ''}|${v.model}`,
          { make: v.make ?? '', model: v.model },
        ]),
    ).values(),
  ];
  const applies = shuffle(published).slice(
    0,
    Math.round(published.length * 0.4),
  );
  for (const k of applies) {
    for (const m of shuffle(modelPairs).slice(0, int(1, 2))) {
      await prisma.knowledgeEntryTruckModel.upsert({
        where: {
          entryId_makeKey_modelKey: {
            entryId: k.entry.id,
            makeKey: m.make.trim().toLowerCase(),
            modelKey: m.model.trim().toLowerCase(),
          },
        },
        create: {
          entryId: k.entry.id,
          makeKey: m.make.trim().toLowerCase(),
          modelKey: m.model.trim().toLowerCase(),
          label: [m.make, m.model].filter(Boolean).join(' '),
        },
        update: {},
      });
    }
  }
  const retired = vehicles.find((v) => !v.isActive);
  const pins: Array<{
    key: string;
    vehicleId: string | undefined;
    part: string;
  }> = [
    {
      key: 'fuel-filter',
      vehicleId:
        vehicles.find((v) => /wing|van/i.test(`${v.model}`))?.id ??
        vehicles[0]?.id,
      part: 'Lift pump (non standard, 24V)',
    },
    {
      key: 'battery',
      vehicleId: pick(vehicles).id,
      part: 'Dual battery tray bracket',
    },
    {
      key: 'clutch-disc',
      vehicleId: retired?.id,
      part: 'Heavy duty clutch cover',
    },
  ];
  for (const pin of pins) {
    const k = keyed.find((x) => x.key === pin.key);
    if (!k || !pin.vehicleId) continue;
    await prisma.knowledgeEntryTruck.upsert({
      where: {
        entryId_vehicleId: { entryId: k.entry.id, vehicleId: pin.vehicleId },
      },
      create: { entryId: k.entry.id, vehicleId: pin.vehicleId },
      update: {},
    });
    const count = await prisma.knowledgeEntryPart.count({
      where: { entryId: k.entry.id },
    });
    await prisma.knowledgeEntryPart.create({
      data: {
        entryId: k.entry.id,
        position: count + 1,
        name: pin.part,
        quantity: 1,
        estimatedUnitCost: pick([4200, 5800, 7400]),
      },
    });
  }

  // ── Linked history: how often each fix was used ────────────────────────
  const linked = await prisma.repairIssue.findMany({
    where: { knowledgeEntryId: { not: null } },
    select: {
      id: true,
      knowledgeEntryId: true,
      categoryId: true,
      createdAt: true,
      followedKnownFix: true,
      repairTicketId: true,
      repairTicket: { select: { repairStatus: true, closedAt: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  const useCount = new Map<string, number>();
  for (const i of linked) {
    useCount.set(
      i.knowledgeEntryId!,
      (useCount.get(i.knowledgeEntryId!) ?? 0) + 1,
    );
  }

  // ── Versions: v1 for every published fix, up to v4 on the busiest ──────
  const busiest = new Set(
    [...published]
      .sort(
        (a, b) =>
          (useCount.get(b.entry.id) ?? 0) - (useCount.get(a.entry.id) ?? 0),
      )
      .slice(0, 6)
      .map((k) => k.entry.id),
  );
  const lapsed = new Set(
    shuffle(published)
      .slice(0, 2)
      .map((k) => k.entry.id),
  );
  const publishedAt = new Map<string, number>();
  for (const k of published) {
    const full = await prisma.knowledgeEntry.findUniqueOrThrow({
      where: { id: k.entry.id },
      include: CONTENT_INCLUDE,
    });
    const live = contentFromEntry(full);
    const total = busiest.has(full.id) ? int(3, 4) : 1;
    const start = full.createdAt.getTime() + DAY;
    const end = Math.max(full.updatedAt.getTime(), start + 30 * DAY);
    let at = start;
    for (let n = 1; n <= total; n++) {
      at =
        n === 1
          ? start
          : Math.min(
              now - 5 * DAY,
              start + ((end - start) * (n - 1)) / total + int(0, 9) * DAY,
            );
      const behind = total - n;
      const content: EntryContent = {
        ...live,
        steps:
          behind === 0
            ? live.steps
            : live.steps.slice(0, Math.max(3, live.steps.length - behind)),
        estimatedHours:
          behind > 0 && live.estimatedHours
            ? Math.max(0.5, live.estimatedHours - 0.5 * behind)
            : live.estimatedHours,
      };
      const publisher = pick([CHIEF, VRMS_ADMIN]);
      await prisma.knowledgeEntryVersion.upsert({
        where: { entryId_number: { entryId: full.id, number: n } },
        create: {
          entryId: full.id,
          number: n,
          content: content,
          note: NOTES[Math.min(n - 1, NOTES.length - 1)],
          publishedById: publisher.id,
          publishedByName: publisher.name,
          publishedByEmail: publisher.email,
          publishedAt: new Date(at),
        },
        update: {},
      });
      if (n > 1) {
        await prisma.knowledgeEntryChange.create({
          data: {
            id: uuid(),
            entryId: full.id,
            ...seedActor(publisher.email),
            action: 'ENTRY_PUBLISHED',
            changes: [
              { field: 'version', before: String(n - 1), after: String(n) },
            ],
            note: NOTES[Math.min(n - 1, NOTES.length - 1)],
            createdAt: new Date(at),
          },
        });
      }
    }
    publishedAt.set(full.id, at);
    // The review date: lapsed on two fixes, a recent Mark reviewed on the old ones
    const baseline = at;
    let lastReviewedAt: Date | null = null;
    let reviewBy = new Date(baseline + 6 * MONTHS);
    if (!lapsed.has(full.id) && reviewBy.getTime() < now) {
      lastReviewedAt = new Date(now - int(10, 60) * DAY);
      reviewBy = new Date(lastReviewedAt.getTime() + 6 * MONTHS);
    }
    await prisma.knowledgeEntry.update({
      where: { id: full.id },
      data: { version: total, reviewBy, lastReviewedAt },
    });
  }

  // The tickets keep the version their steps were copied from
  await prisma.$executeRaw`
    UPDATE repair_issues i SET knowledge_version = COALESCE((
      SELECT max(v.number) FROM knowledge_entry_versions v
       WHERE v.entry_id = i.knowledge_entry_id AND v.published_at <= i.created_at), 1)
     WHERE i.knowledge_entry_id IS NOT NULL`;

  // Ticket parts remember the fix part line they came from (the usual unit cost reads them)
  await prisma.$executeRaw`
    UPDATE repair_parts p SET knowledge_entry_part_id = l.id
      FROM knowledge_entry_parts l
      JOIN repair_issues i ON i.knowledge_entry_id = l.entry_id
     WHERE i.repair_ticket_id = p.repair_ticket_id
       AND lower(p.description) = lower(l.name)`;

  // ── Returned issues: the verifier sent them back once ──────────────────
  const closedLinked = linked.filter(
    (i) => i.repairTicket.repairStatus === 'CLOSED' && i.repairTicket.closedAt,
  );
  const weak = keyed.find((k) => k.key === 'injector')?.entry.id;
  // Sent back at verify: about 1 in 5 on long, tricky jobs, 1 in 8 on mid-size ones, 1 in 16 on
  // quick ones (the repeat links below add the trucks that come back later). One weak fix stays bad.
  const hours = new Map(
    (
      await prisma.knowledgeEntry.findMany({
        select: { id: true, estimatedHours: true },
      })
    ).map((e) => [e.id, e.estimatedHours ? Number(e.estimatedHours) : 0]),
  );
  const returnRate = (entryId: string) => {
    if (entryId === weak) return 0.45;
    const h = hours.get(entryId) ?? 0;
    return h >= 6 ? 0.2 : h >= 3 ? 0.125 : 0.0625;
  };
  for (const i of closedLinked) {
    const rate = returnRate(i.knowledgeEntryId!);
    if (!chance(rate)) continue;
    const closed = i.repairTicket.closedAt!.getTime();
    const at = Math.max(
      i.createdAt.getTime() + HOUR,
      closed - between(1, 3) * DAY,
    );
    await prisma.repairIssue.update({
      where: { id: i.id },
      data: { firstReturnedAt: new Date(at) },
    });
  }

  // ── Not followed: a tenth of the closed uses, with a reason ────────────
  const reasons: FixFeedbackReason[] = [
    'STEPS_DIDNT_FIT',
    'STEPS_DIDNT_FIT',
    'STEP_MISSING',
    'WRONG_PARTS',
    'OUT_OF_DATE',
    'TOO_VAGUE',
    'WRONG_PROBLEM',
  ];
  const oldFix = keyed.find((k) => k.key === 'starter')?.entry.id;
  const issueVersion = new Map(
    (
      await prisma.repairIssue.findMany({
        where: { knowledgeEntryId: { not: null } },
        select: { id: true, knowledgeVersion: true },
      })
    ).map((r) => [r.id, r.knowledgeVersion ?? 1]),
  );
  let notFollowed = 0;
  for (const i of closedLinked) {
    const forced = i.knowledgeEntryId === oldFix && notFollowed < 4;
    if (!forced && !chance(0.05)) continue;
    const mechanic = pick(NAMED_MECHANICS);
    const reason: FixFeedbackReason = forced ? 'OUT_OF_DATE' : pick(reasons);
    notFollowed += forced ? 1 : 0;
    await prisma.repairIssue.update({
      where: { id: i.id },
      data: { followedKnownFix: false },
    });
    await prisma.knowledgeFeedback.create({
      data: {
        entryId: i.knowledgeEntryId!,
        entryVersion: issueVersion.get(i.id) ?? 1,
        repairIssueId: i.id,
        kind: 'NOT_FOLLOWED',
        reason,
        createdById: mechanic.id,
        createdByName: mechanic.name,
        createdByEmail: mechanic.email,
        createdAt: new Date(i.repairTicket.closedAt!.getTime() - HOUR),
        // Older ones went with a Mark reviewed; only the recent ones are still open
        ...(!forced && i.repairTicket.closedAt!.getTime() < now - 45 * DAY
          ? {
              handledAt: new Date(
                i.repairTicket.closedAt!.getTime() + 20 * DAY,
              ),
              handledById: CHIEF.id,
              handledByName: CHIEF.name,
              handledNote: 'Reviewed',
            }
          : {}),
      },
    });
  }

  // ── Flags: one Unsafe, one Out of date, one handled by a publish ───────
  const flag = async (
    key: string,
    reason: FixFeedbackReason,
    note: string | null,
    daysAgo: number,
    handledIn?: number,
  ) => {
    const k = keyed.find((x) => x.key === key);
    if (!k) return;
    const who = pick(NAMED_MECHANICS);
    const version =
      (
        await prisma.knowledgeEntry.findUniqueOrThrow({
          where: { id: k.entry.id },
        })
      ).version ?? 1;
    await prisma.knowledgeFeedback.create({
      data: {
        entryId: k.entry.id,
        entryVersion: handledIn ? Math.max(1, handledIn - 1) : version,
        kind: 'FLAG',
        reason,
        note,
        createdById: who.id,
        createdByName: who.name,
        createdByEmail: who.email,
        createdAt: new Date(now - daysAgo * DAY),
        ...(handledIn
          ? {
              handledAt: new Date(now - (daysAgo - 3) * DAY),
              handledById: CHIEF.id,
              handledByName: CHIEF.name,
              handledNote: `Handled in v${handledIn}`,
            }
          : {}),
      },
    });
  };
  await flag(
    'rotor-warp',
    'UNSAFE',
    'No torque value for the wheel nuts. One backed off after the road test.',
    4,
  );
  await flag(
    'alternator',
    'OUT_OF_DATE',
    'New units use a different connector.',
    11,
  );
  await flag(
    'brake-pads',
    'WRONG_PARTS',
    'The pad set differs on the newer Isuzu Forward.',
    40,
    2,
  );

  // ── Ticket changes: steps added and reworded on tickets ────────────────
  const stepChange = async (
    key: string,
    kind: 'ADDED' | 'REWORDED',
    text: string,
    tickets: number,
  ) => {
    const k = keyed.find((x) => x.key === key);
    if (!k) return;
    const issues = shuffle(
      linked.filter((i) => i.knowledgeEntryId === k.entry.id),
    ).slice(0, tickets);
    for (const issue of issues) {
      const steps = await prisma.repairIssueStep.findMany({
        where: { repairIssueId: issue.id },
        orderBy: { position: 'asc' },
      });
      if (steps.length === 0) continue;
      if (kind === 'ADDED') {
        await prisma.repairIssueStep.create({
          data: {
            repairIssueId: issue.id,
            position: steps[steps.length - 1].position + 1,
            text,
            origin: StepOrigin.ADDED,
          },
        });
      } else {
        // The same fix's first step, reworded the same way on every ticket
        const target = steps[0];
        await prisma.repairIssueStep.update({
          where: { id: target.id },
          data: {
            originalText: target.text,
            text: `${target.text.replace(/\.$/, '')}, and photograph how the stands sit.`,
            editedAt: new Date(issue.createdAt.getTime() + 2 * HOUR),
          },
        });
      }
    }
  };
  await stepChange(
    'battery',
    'ADDED',
    'Test the alternator output before replacing the battery',
    4,
  );
  await stepChange('brake-pads', 'REWORDED', '', 4);
  await stepChange(
    'shocks',
    'ADDED',
    'Replace both shocks on the axle together',
    2,
  );
  const ignored = keyed.find((k) => k.key === 'clutch-disc');
  if (ignored) {
    await prisma.knowledgeTicketChangeDecision.create({
      data: {
        entryId: ignored.entry.id,
        textKey: 'a'.repeat(64),
        kind: 'ADDED',
        label: 'Wash the flywheel with brake cleaner',
        decision: 'IGNORED',
        decidedByName: CHIEF.name,
        decidedByEmail: CHIEF.email,
      },
    });
  }

  // ── Offers: what the matches showed, and what was picked or skipped ────
  const sameCategory = (categoryId: string | null, exceptId: string | null) =>
    published.filter(
      (k) =>
        k.entry.status === 'ACTIVE' &&
        k.entry.categoryId === categoryId &&
        k.entry.id !== exceptId,
    );
  const offerRows: Prisma.KnowledgeOfferCreateManyInput[] = [];
  const have = new Set<string>();
  const add = (
    issueId: string,
    entryId: string,
    outcome: 'PICKED' | 'SKIPPED' | 'PENDING' | 'VOID',
    rank: number,
    shownAt: number,
    version: number,
  ) => {
    if (have.has(`${issueId}|${entryId}`)) return;
    have.add(`${issueId}|${entryId}`);
    offerRows.push({
      id: uuid(),
      repairIssueId: issueId,
      entryId,
      entryVersion: version,
      source: 'WORD_SEARCH',
      surface: pick(['TICKET_PANEL', 'REPAIR_FORM', 'PHONE'] as const),
      rank,
      outcome,
      shownAt: new Date(shownAt),
      resolvedAt:
        outcome === 'PENDING'
          ? null
          : new Date(shownAt + between(5, 90) * 60_000),
    });
  };
  for (const i of linked) {
    const entryId = i.knowledgeEntryId!;
    const shown = i.createdAt.getTime() + int(1, 20) * 60_000;
    add(i.id, entryId, 'PICKED', int(1, 3), shown, issueVersion.get(i.id) ?? 1);
    if (chance(0.35)) {
      const others = shuffle(sameCategory(i.categoryId, entryId)).slice(
        0,
        int(1, 2),
      );
      others.forEach((o, n) =>
        add(i.id, o.entry.id, 'SKIPPED', n + 2, shown, o.entry.version ?? 1),
      );
    }
  }
  // One fix mechanics keep passing over: well over half of its offers skipped
  const passedOver = keyed.find((k) => k.key === 'radiator-clog');
  if (passedOver) {
    const stranger = linked.filter(
      (i) =>
        i.categoryId === passedOver.entry.categoryId &&
        i.knowledgeEntryId !== passedOver.entry.id,
    );
    const fresh = Math.max(
      publishedAt.get(passedOver.entry.id) ?? 0,
      now - 45 * DAY,
    );
    shuffle(stranger)
      .slice(0, 9)
      .forEach((i, n) => {
        add(
          i.id,
          passedOver.entry.id,
          n < 7 ? 'SKIPPED' : 'PICKED',
          2,
          fresh + (n + 1) * DAY,
          1,
        );
      });
  }
  // Matches shown on tickets still open, and on cancelled ones
  const openIssues = await prisma.repairIssue.findMany({
    where: {
      knowledgeEntryId: null,
      repairTicket: {
        repairStatus: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS'] },
      },
    },
    select: { id: true, categoryId: true, createdAt: true },
    take: 12,
  });
  for (const i of openIssues) {
    for (const [n, o] of sameCategory(i.categoryId, null)
      .slice(0, 2)
      .entries()) {
      add(
        i.id,
        o.entry.id,
        'PENDING',
        n + 1,
        i.createdAt.getTime() + 5 * 60_000,
        o.entry.version ?? 1,
      );
    }
  }
  const cancelled = await prisma.repairIssue.findMany({
    where: {
      knowledgeEntryId: null,
      repairTicket: { repairStatus: 'CANCELLED' },
    },
    select: { id: true, categoryId: true, createdAt: true },
    take: 4,
  });
  for (const i of cancelled) {
    const o = sameCategory(i.categoryId, null)[0];
    if (o)
      add(
        i.id,
        o.entry.id,
        'VOID',
        1,
        i.createdAt.getTime() + 5 * 60_000,
        o.entry.version ?? 1,
      );
  }
  await prisma.knowledgeOffer.createMany({
    data: offerRows,
    skipDuplicates: true,
  });

  // ── A draft in progress: the next version of a busy fix ────────────────
  const drafted = keyed.find((k) => k.key === 'tie-rod');
  if (drafted) {
    const full = await prisma.knowledgeEntry.findUniqueOrThrow({
      where: { id: drafted.entry.id },
      include: CONTENT_INCLUDE,
    });
    const live = contentFromEntry(full);
    await prisma.knowledgeEntryDraft.create({
      data: {
        entryId: full.id,
        content: {
          ...live,
          steps: [...live.steps, 'Re-check the toe after the first loaded run'],
        },
        baseVersion: full.version ?? 1,
        authorId: CHIEF.id,
        updatedByName: CHIEF.name,
        updatedByEmail: CHIEF.email,
      },
    });
  }

  // ── The repeat links, over closed history in the order it happened ─────
  const windowDays = 30;
  const everyIssue = await prisma.repairIssue.findMany({
    select: { id: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  let repeats = 0;
  for (const { id } of everyIssue) {
    if (await matchRepeat(prisma, id, windowDays, 'create')) repeats++;
  }

  await refreshSearch(
    prisma,
    entries.map((e) => e.id),
  );
  console.log(
    `  ${published.length} fixes versioned (${busiest.size} with history), ${offerRows.length} offers, ` +
      `${notFollowed} forced not followed, ${repeats} repeat links\n`,
  );
}

/**
 * `--reference` (hosted bootstrap): the fixes as published version 1, with their components and
 * the search words, credited to the setup actor. No tickets, people or history.
 */
export async function seedKnownFixesReference(prisma: Db, now: number) {
  const categories = await prisma.issueCategory.findMany();
  const categoryId = new Map(categories.map((c) => [c.name, c.id]));
  const componentId = new Map<string, string>();
  for (const [category, names] of Object.entries(COMPONENTS)) {
    const cat = categoryId.get(category);
    if (!cat) continue;
    for (const [i, name] of names.entries()) {
      const row = await prisma.knowledgeComponent.create({
        data: {
          categoryId: cat,
          name,
          nameKey: name.toLowerCase(),
          sortOrder: i,
        },
      });
      componentId.set(`${category}|${name}`, row.id);
    }
  }
  await prisma.knowledgeSynonymGroup.createMany({
    data: SYNONYMS.map((words) => ({
      words,
      createdByEmail: 'setup@welinc.app',
      updatedByEmail: 'setup@welinc.app',
    })),
  });
  const entries = await prisma.knowledgeEntry.findMany({
    include: { ...CONTENT_INCLUDE, category: { select: { name: true } } },
  });
  const keyOf = new Map(
    PROBLEMS.flatMap((p) => (p.entry ? [[p.entry.name, p.key] as const] : [])),
  );
  for (const e of entries) {
    const component = COMPONENT_OF[keyOf.get(e.name) ?? ''];
    const cid = component
      ? componentId.get(`${e.category.name}|${component}`)
      : undefined;
    if (cid) {
      await prisma.knowledgeEntry.update({
        where: { id: e.id },
        data: { componentId: cid },
      });
    }
    if (e.status === 'DRAFT') continue;
    const content = contentFromEntry({ ...e, componentId: cid ?? null });
    await prisma.knowledgeEntryVersion.create({
      data: {
        entryId: e.id,
        number: 1,
        content: content,
        note: 'First version',
        publishedByName: 'WeLinc setup',
        publishedByEmail: 'setup@welinc.app',
        publishedAt: new Date(now),
      },
    });
    await prisma.knowledgeEntry.update({
      where: { id: e.id },
      data: { version: 1, reviewBy: new Date(now + 6 * MONTHS) },
    });
  }
  await refreshSearch(
    prisma,
    entries.map((e) => e.id),
  );
}
