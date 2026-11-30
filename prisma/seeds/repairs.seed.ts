import {
  Driver,
  Prisma,
  PrismaClient,
  RepairPriority,
  RepairStatus,
} from '@prisma/client';
import {
  CANCEL_REASONS,
  CHANGE_SUGGESTIONS,
  DUE_EARLIER_REASONS,
  DUE_LATER_REASONS,
  NEW_ENTRY_SUGGESTIONS,
  PROBLEMS,
  Problem,
  REMARKS,
  SEND_BACK_REMARKS,
  UNLOCK_REASONS,
} from './catalog';
import type { SeededDriver } from './drivers.seed';
import {
  busiestGarage,
  daysUntilNextVisit,
  FleetTruck,
  pickInShop,
  problemWeight,
} from './fleet';
import { SeededEntry } from './knowledge.seed';
import {
  computeDueAt,
  decimalHours,
  dueReason,
  type DueSettings,
} from '../../src/modules/vrms/due-dates';
import { SETTINGS_CATALOG } from '../../src/settings/catalog';
import { CHIEF, seedActor, VRMS_ADMIN } from './shared-ids';
import {
  AuditEventData,
  costEvent,
  createdEvent,
  dueDateEvent,
  garageEvent,
  knowledgeLinkEvent,
  mechanicsChangedEvent,
  statusEvent,
  unlockEvent,
} from '../../src/modules/vrms/audit-events';
import {
  DAY,
  HOUR,
  addWorkHours,
  around,
  between,
  chance,
  duringShopHours,
  int,
  manilaDateKey,
  manilaYearAgo,
  peso,
  pick,
  quarter,
  random,
  shuffle,
  uuid,
  weighted,
} from './random';

// Plays out each linked truck's repair history over the last 12 months (spec 0032), in order, so
// tickets never overlap on one truck, odometers only go up and stay below today's VMMS reading,
// and a ticket's status is wherever its own timeline has reached today. Every change writes the
// audit row the API would write (spec 0010 shape), with the welinc-auth id, name and role from
// shared-ids.ts, and due dates follow the spec 0030 rules. Trucks themselves are never written:
// VMMS owns them, and the fleet sync would undo any change (AC-5a).
const ADMIN = VRMS_ADMIN.email;
const PRIORITY_RANK: Record<RepairPriority, number> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
};

// Home garage of the mechanics who have a demo login; the rest are spread round robin
const HOME_GARAGE: Record<string, string> = {
  'mech.juan@welinc.com': 'Sta. Rosa',
  'mech.pedro@welinc.com': 'Sta. Rosa',
  'vrms.chief@welinc.com': 'Sta. Rosa',
  'mech.rommel@welinc.com': 'Marikina',
  'mech.isabel@welinc.com': 'Pulilan',
  'mech.carl@welinc.com': 'Pulilan',
};

type Crew = {
  id: string;
  name: string;
  email: string | null;
  garage: string;
  demo: boolean;
  busyUntil: number;
  /** Open tickets held today; a mechanic juggles a few, at most MAX_OPEN. */
  openCount: number;
  /** Already working a truck: one In progress job at a time. */
  inProgress: boolean;
  /** How much work this person draws, fixed per person, so some are busier than others. */
  activity: number;
};

const MAX_OPEN = 4;

/** Spec 0030: the catalog defaults, so seeded dates follow the same rules as real ones. */
const DUE_SETTINGS: DueSettings = {
  priorityHours: {
    CRITICAL: settingDefault('tickets.due_hours_critical'),
    HIGH: settingDefault('tickets.due_hours_high'),
    MEDIUM: settingDefault('tickets.due_hours_medium'),
    LOW: settingDefault('tickets.due_hours_low'),
  },
  knowledgeOn: true,
};

function settingDefault(key: string): number {
  const entry = SETTINGS_CATALOG.find((e) => e.key === key);
  if (!entry || typeof entry.default !== 'number') {
    throw new Error(`No int setting ${key}`);
  }
  return entry.default;
}

type Rows = {
  tickets: Prisma.RepairTicketCreateManyInput[];
  issues: Prisma.RepairIssueCreateManyInput[];
  steps: Prisma.RepairIssueStepCreateManyInput[];
  parts: Prisma.RepairPartCreateManyInput[];
  audits: Prisma.AuditLogCreateManyInput[];
  assignments: Prisma.TicketAssignmentCreateManyInput[];
};

type IssueMeta = {
  id: string;
  ticketId: string;
  problem: Problem;
  entryId: string | null;
  createdAt: number;
  closed: boolean;
  cancelled: boolean;
};

export async function seedRepairs(
  prisma: PrismaClient,
  ctx: {
    now: number;
    vehicles: FleetTruck[];
    drivers: SeededDriver[];
    entries: Map<string, SeededEntry>;
    categoryId: Map<string, string>;
  },
) {
  const { now, entries, categoryId } = ctx;
  console.log(
    `Simulating 12 months of repair history on ${ctx.vehicles.length} linked trucks...`,
  );

  const garages = new Map(
    (
      await prisma.garage.findMany({
        where: { isActive: true, deletedAt: null },
      })
    ).map((g) => [g.name, g]),
  );
  // Spec 0030: the hours each due date is worked out from (the migration's starting hours)
  const categoryHours = new Map(
    (await prisma.issueCategory.findMany()).map((c) => [
      c.id,
      { name: c.name, hours: decimalHours(c.fixHours) },
    ]),
  );
  const entryHours = new Map(
    (
      await prisma.knowledgeEntry.findMany({
        select: { id: true, estimatedHours: true },
      })
    ).map((e) => [e.id, decimalHours(e.estimatedHours)]),
  );
  // As on create: the date when the ticket was logged, from its issues pushed just before it.
  // No knowledge history at that moment, so a linked issue counts its fix's estimate.
  // `at` is when the date is worked out: create, or a later priority edit (which can escalate)
  const dueResult = (
    ticketId: string,
    priority: RepairPriority,
    createdAt: number,
    at = createdAt,
  ) => {
    const issues = rows.issues
      .filter((issue) => issue.repairTicketId === ticketId)
      .map((issue) => {
        const category = issue.categoryId
          ? categoryHours.get(issue.categoryId)
          : undefined;
        return {
          id: issue.id!,
          description: issue.description,
          categoryName: category?.name ?? null,
          categoryFixHours: category?.hours ?? null,
          knowledgeEntryId: issue.knowledgeEntryId ?? null,
          estimatedHours: issue.knowledgeEntryId
            ? (entryHours.get(issue.knowledgeEntryId) ?? null)
            : null,
        };
      });
    return computeDueAt(
      { priority, createdAt: new Date(createdAt) },
      issues,
      DUE_SETTINGS,
      new Map(),
      new Date(at),
    );
  };

  // ── Crews ────────────────────────────────────────────────────────────────
  const inHouse = await prisma.mechanic.findMany({
    where: { isActive: true },
    orderBy: { name: 'asc' },
  });
  const garageNames = [...garages.keys()];
  let roundRobin = 0;
  const crews: Crew[] = inHouse.map((m) => {
    const email = m.email;
    const home = email ? HOME_GARAGE[email] : undefined;
    return {
      id: m.id,
      name: m.name,
      email,
      garage: home ?? garageNames[roundRobin++ % garageNames.length],
      demo: !!home,
      busyUntil: 0,
      openCount: 0,
      inProgress: false,
      // A few regulars carry most of the floor; the demo logins always have live work
      activity: home
        ? 3
        : weighted([0.15, 1, 2.5], (w) =>
            w === 0.15 ? 45 : w === 1 ? 40 : 15,
          ),
    };
  });

  // Each truck has a regular driver from its garage. people.json has no garage, so the drivers are
  // spread over the garages that hold trucks, in id order (the same on every reseed)
  const truckGarages = [...new Set(ctx.vehicles.map((t) => t.garage))].sort();
  const driverGarage = new Map(
    ctx.drivers.map((d, i) => [
      d.driver.id,
      truckGarages[i % truckGarages.length],
    ]),
  );
  const allDrivers = ctx.drivers.map((d) => d.driver);
  const driversAt = (garage: string): Driver[] => {
    const here = allDrivers.filter((d) => driverGarage.get(d.id) === garage);
    return here.length ? here : allDrivers;
  };

  const rows: Rows = {
    tickets: [],
    issues: [],
    steps: [],
    parts: [],
    audits: [],
    assignments: [],
  };
  const issueMeta: IssueMeta[] = [];
  const repairNumbers = new Set<string>();
  const counts = Object.fromEntries(
    Object.values(RepairStatus).map((s) => [s, 0]),
  ) as Record<RepairStatus, number>;

  const audit = (
    ticketId: string,
    at: number,
    email: string,
    event: AuditEventData,
  ) =>
    rows.audits.push({
      id: uuid(),
      repairTicketId: ticketId,
      ...seedActor(email),
      action: event.action,
      changes: event.changes,
      note: event.note,
      createdAt: new Date(at),
    });

  // ── Edits a person makes after create, each writing the rows the API writes ──
  type DueSource = 'PRIORITY' | 'ISSUE_TYPE' | 'MANUAL';
  type Edit = { at: number; email: string };
  const editStamp = (edit: Edit) => ({
    editedAt: new Date(edit.at),
    editedByUserId: seedActor(edit.email).actorUserId,
    editedByName: seedActor(edit.email).actorName,
  });

  /** Spec 0019: the Admin raises the priority; an automatic date moves with it (spec 0030). */
  const raisePriority = (
    ticketId: string,
    priority: RepairPriority,
    createdAt: number,
    dueBefore: Date,
    at: number,
  ) => {
    const next: RepairPriority =
      priority === 'LOW'
        ? pick<RepairPriority>(['MEDIUM', 'HIGH'])
        : priority === 'MEDIUM'
          ? 'HIGH'
          : 'CRITICAL';
    const after = dueResult(ticketId, next, createdAt, at);
    audit(ticketId, at, ADMIN, {
      action: 'TICKET_EDITED',
      changes: [{ field: 'priority', before: priority, after: next }],
      note: null,
    });
    // setDueAt's row, 1 ms after the edit (stampedAt): one action, one bell item (AC-31)
    if (+after.dueAt !== +dueBefore) {
      audit(
        ticketId,
        at + 1,
        ADMIN,
        dueDateEvent(dueBefore, after.dueAt, dueReason(after, 'PRIORITY')),
      );
    }
    return {
      priority: next,
      dueAt: after.dueAt,
      dueAtSource: after.source as DueSource,
      edit: { at: at + 1, email: ADMIN },
    };
  };

  /** Spec 0030: the Admin moves the date by hand, earlier or later, and says why. */
  const moveDueByHand = (ticketId: string, dueBefore: Date, at: number) => {
    let moved = +dueBefore + (chance(0.5) ? -1 : 1) * between(2, 8) * HOUR;
    if (moved < at + HOUR) moved = +dueBefore + between(4, 24) * HOUR;
    const dueAt = new Date(Math.round(moved / 60_000) * 60_000);
    const reason = pick(
      +dueAt < +dueBefore ? DUE_EARLIER_REASONS : DUE_LATER_REASONS,
    );
    audit(ticketId, at, ADMIN, dueDateEvent(dueBefore, dueAt, reason));
    return {
      dueAt,
      dueAtSource: 'MANUAL' as DueSource,
      edit: { at, email: ADMIN },
    };
  };

  /** Spec 0019: the Chief takes one mechanic off the job (the Admin, when it is the Chief). */
  const removeMechanic = (
    ticketId: string,
    off: { name: string; email: string | null },
    at: number,
  ): Edit => {
    const by = off.email === CHIEF.email ? ADMIN : CHIEF.email;
    audit(ticketId, at, by, mechanicsChangedEvent('removed', [off.name]));
    return { at, email: by };
  };

  const windowStart = manilaYearAgo(now);
  const today = windowStart + Math.floor((now - windowStart) / DAY) * DAY;
  const busiest = busiestGarage(ctx.vehicles);
  // AC-8: about one truck in ten is in the shop today (at least one), picked up front
  const inShop = pickInShop(ctx.vehicles, busiest);

  for (const truck of ctx.vehicles) {
    const { vehicle } = truck;
    const shopToday = inShop.has(vehicle.id);
    // AC-5a: the history ends at today's VMMS odometer, so it starts that many working days back
    const todayKm = vehicle.odometer;
    // Counted from Manila midnight today, so two runs on one day give the same kilometres (AC-7)
    const startKm = Math.max(
      0,
      todayKm -
        Math.round(truck.kmPerDay * ((today - windowStart) / DAY) * (6 / 7)),
    );
    // Always below today's reading: the truck kept driving after each visit
    const capAt = (at: number) =>
      Math.max(
        startKm,
        todayKm -
          1 -
          Math.round(truck.kmPerDay * (Math.max(0, today - at) / DAY) * 0.5),
      );
    let km = startKm;
    const drive = (to: number, days: number) => {
      const next =
        km + Math.round(truck.kmPerDay * days * (6 / 7) * between(0.85, 1.15));
      km = Math.max(km, Math.min(next, capAt(to)));
    };
    const regular = pick(driversAt(truck.garage)) as Driver | undefined;
    // A truck that is not in the shop today had its last visit at least two weeks ago
    const end = shopToday ? now - between(6, 12) * DAY : now - 14 * DAY;

    // AC-6: the year starts partway through a truck's gap between visits, so its first visit lands
    // in the window's first weeks; nothing is dated before the window
    let t =
      windowStart -
      between(0.2, 0.9) * daysUntilNextVisit(truck, busiest, windowStart) * DAY;
    let open = false;
    let freeSince = windowStart; // when the truck last left the shop

    for (;;) {
      const gapDays = daysUntilNextVisit(truck, busiest, t);
      t += gapDays * DAY;
      if (t >= end) break;
      if (t < windowStart) continue;
      const createdAt = duringShopHours(t);
      drive(createdAt, gapDays);
      const result = buildTicket({ truck, createdAt, km, regular });
      if (!result) continue;
      if (!result.closedAt) {
        open = true;
        break;
      }
      t = result.closedAt;
      freeSince = t;
    }

    // In the shop today: one open ticket from the last two days (a quick cancel tries again)
    for (let attempt = 0; shopToday && !open && attempt < 5; attempt++) {
      let createdAt = duringShopHours(
        Math.max(freeSince + DAY, now - between(0.05, 2) * DAY),
      );
      if (createdAt <= freeSince) createdAt = freeSince + 30 * 60_000;
      if (createdAt >= now - HOUR) break;
      drive(createdAt, (createdAt - freeSince) / DAY);
      const result = buildTicket({ truck, createdAt, km, regular });
      if (!result) continue;
      if (result.closedAt) freeSince = result.closedAt;
      else open = true;
    }
  }

  function buildTicket(args: {
    truck: FleetTruck;
    createdAt: number;
    km: number;
    regular: Driver | undefined;
  }) {
    const { truck, createdAt, km } = args;
    const { vehicle } = truck;
    const daysAgo = (now - createdAt) / DAY;

    // ── What is wrong ──
    const possible = PROBLEMS.filter(
      (p) =>
        p.weight > 0 &&
        (!p.recentDays || daysAgo <= p.recentDays) &&
        (!p.beforeDaysAgo || daysAgo >= p.beforeDaysAgo),
    );
    const issueCount = weighted([1, 2, 3], (n) =>
      n === 1 ? 78 : n === 2 ? 18 : 4,
    );
    const problems: Problem[] = [];
    while (problems.length < issueCount) {
      const p = weighted(possible, (x) =>
        problemWeight(x, truck.size, createdAt),
      );
      if (!problems.includes(p)) problems.push(p);
    }
    const priority = problems.reduce<RepairPriority>(
      (top, p) =>
        PRIORITY_RANK[p.priority] > PRIORITY_RANK[top] ? p.priority : top,
      'LOW',
    );

    // ── Where and who ──
    const others = garageNames.filter((g) => g !== truck.garage);
    const garageName =
      chance(0.9) || !others.length ? truck.garage : pick(others);
    const garage = garages.get(garageName)!;
    const pool = driversAt(truck.garage);
    const driver: Driver | undefined =
      args.regular && pool.includes(args.regular) && chance(0.75)
        ? args.regular
        : pick(pool);

    // ── Timeline (computed first, so the status is wherever it has reached today) ──
    const issueHours = problems.map((p) =>
      quarter(around(p.laborHours[0], p.laborHours[1])),
    );
    const crewSize =
      issueHours.reduce((a, b) => a + b, 0) > 4 && chance(0.45) ? 2 : 1;
    const workHours =
      issueHours.reduce((a, b) => a + b, 0) / (crewSize === 2 ? 1.6 : 1);
    // Waits in working hours: for a free bay and mechanic, for parts, for the admin to encode and verify
    const QUEUE: Record<RepairPriority, [number, number]> = {
      CRITICAL: [0.25, 2],
      HIGH: [1, 10],
      MEDIUM: [3, 20],
      LOW: [6, 36],
    };
    const startAt = addWorkHours(createdAt, between(...QUEUE[priority]));
    const partsWait = chance(0.3) ? between(1, 5) * DAY : 0;
    const firstFvAt = addWorkHours(startAt + partsWait, workHours);
    // Now and then the Chief's check sends the job back (move M6) and the crew sends it again
    const sentBack = chance(0.07);
    const returnAt = sentBack
      ? addWorkHours(firstFvAt, between(0.5, 6))
      : firstFvAt;
    const fvAt = sentBack ? addWorkHours(returnAt, between(1, 6)) : firstFvAt;
    const costAt = addWorkHours(fvAt, between(0.5, 8));
    const completeAt = addWorkHours(costAt, between(0.5, 12));

    const cancels = !sentBack && chance(0.05);
    const cancelFromProgress = cancels && chance(0.3);
    const cancelAt = cancels
      ? addWorkHours(cancelFromProgress ? startAt : createdAt, between(0.5, 12))
      : Infinity;

    let status: RepairStatus;
    if (cancels && cancelAt <= now) status = RepairStatus.CANCELLED;
    else if (cancels)
      status =
        cancelFromProgress && now >= startAt
          ? RepairStatus.IN_PROGRESS
          : RepairStatus.ASSIGNED;
    else if (now < startAt) status = RepairStatus.ASSIGNED;
    else if (now < firstFvAt) status = RepairStatus.IN_PROGRESS;
    else if (now < returnAt) status = RepairStatus.FOR_VERIFICATION;
    // Sent back and being worked on again
    else if (now < fvAt) status = RepairStatus.IN_PROGRESS;
    else if (now < completeAt) status = RepairStatus.FOR_VERIFICATION;
    else status = RepairStatus.CLOSED;

    const isOpen =
      status !== RepairStatus.CLOSED && status !== RepairStatus.CANCELLED;
    const closedAt =
      status === RepairStatus.CLOSED
        ? completeAt
        : status === RepairStatus.CANCELLED
          ? cancelAt
          : null;
    const reachedProgress =
      status === RepairStatus.CANCELLED
        ? cancelFromProgress
        : status !== RepairStatus.ASSIGNED;
    const reachedVerification =
      status === RepairStatus.FOR_VERIFICATION ||
      status === RepairStatus.CLOSED;
    // The latest move to For verification that has happened: the first one while it still waits
    const fvDoneAt = sentBack && now < fvAt ? firstFvAt : fvAt;
    const returned = sentBack && now >= returnAt;
    const costsIn =
      status === RepairStatus.CLOSED ||
      (status === RepairStatus.FOR_VERIFICATION && costAt <= now);

    // ── Crew ──
    // Today's open work: a mechanic juggles up to MAX_OPEN jobs but works one truck at a time,
    // and busier people draw more of it. Past work: whoever was free at the garage.
    const working = status === RepairStatus.IN_PROGRESS;
    const atGarage = crews.filter((c) => c.garage === garageName);
    const canTake = (c: Crew) =>
      c.openCount < MAX_OPEN && !(working && c.inProgress);
    const free = isOpen
      ? atGarage.filter(canTake)
      : atGarage.filter((c) => c.busyUntil <= createdAt);
    const candidates = free.length >= crewSize ? free : atGarage;
    // Every demo login (the Chief included) gets at least two live jobs
    const demoWanting = isOpen
      ? candidates.filter((c) => c.demo && c.openCount < 2 && canTake(c))
      : [];
    const lead = demoWanting.length
      ? pick(demoWanting)
      : weighted(candidates, (c) => (isOpen ? c.activity : c.demo ? 5 : 1));
    const crew: Crew[] = [lead];
    if (crewSize === 2) {
      const second = candidates.filter((c) => c !== lead);
      if (second.length)
        crew.push(
          weighted(second, (c) => (isOpen ? c.activity : c.demo ? 3 : 1)),
        );
    }
    for (const c of crew) {
      if (isOpen) {
        c.openCount += 1;
        if (working) c.inProgress = true;
      } else {
        c.busyUntil = closedAt!;
      }
    }
    const worker = crew[0].email ?? ADMIN;

    // ── Ticket ──
    const ticketId = uuid();
    let repairNumber: string;
    do {
      repairNumber = `REP-${manilaDateKey(createdAt)}-${Math.floor(
        random() * 36 ** 4,
      )
        .toString(36)
        .toUpperCase()
        .padStart(4, '0')}`;
    } while (repairNumbers.has(repairNumber));
    repairNumbers.add(repairNumber);

    // Picked up front, because the status change rows carry them as their note
    const cancellationReason =
      status === RepairStatus.CANCELLED ? pick(CANCEL_REASONS) : null;
    const remarks = reachedVerification && chance(0.3) ? pick(REMARKS) : null;
    const sendBackRemark = sentBack ? pick(SEND_BACK_REMARKS) : null;

    audit(ticketId, createdAt, ADMIN, createdEvent());
    let lastChange = createdAt;

    // Logged at the wrong garage now and then, moved within the hour
    if (chance(0.02) && garageNames.length > 1) {
      const from = pick(garageNames.filter((g) => g !== garageName));
      const at = createdAt + between(10, 50) * 60_000;
      audit(ticketId, at, ADMIN, garageEvent(from, garageName));
      lastChange = at;
    }

    if (reachedProgress) {
      audit(
        ticketId,
        startAt,
        worker,
        statusEvent(RepairStatus.ASSIGNED, RepairStatus.IN_PROGRESS),
      );
      lastChange = startAt;
    }

    // ── Issues ──
    problems.forEach((problem, index) => {
      const issueId = uuid();
      const entry = entries.get(problem.key);
      const pickable = (at: number) =>
        !!entry &&
        entry.activeFrom != null &&
        entry.activeFrom <= at &&
        (entry.inactiveFrom == null || at < entry.inactiveFrom);

      // Linked at create (picked in the form), later by the mechanic, or by an editor's backfill
      let linkAt: number | null = null;
      let linkBy: string | null = null;
      if (entry && pickable(createdAt) && chance(0.94)) {
        linkAt = createdAt;
      } else if (entry && reachedProgress && pickable(startAt) && chance(0.4)) {
        linkAt = startAt + between(5, 40) * 60_000;
        linkBy = worker;
      } else if (
        entry &&
        entry.activeFrom != null &&
        createdAt < entry.activeFrom &&
        status !== RepairStatus.CANCELLED &&
        chance(0.85)
      ) {
        linkAt = entry.activeFrom + index * 1000;
        linkBy = entry.createdByEmail;
      }
      const linked = linkAt != null && linkAt <= now;
      if (linked && linkBy) {
        audit(
          ticketId,
          linkAt!,
          linkBy,
          knowledgeLinkEvent(issueId, null, entry!.name),
        );
        // A mechanic's link touches the ticket; an editor's backfill never does (AC-33)
        if (linkBy === worker) lastChange = Math.max(lastChange, linkAt!);
      }
      // Steps are copied only while the ticket is still open when it gets linked
      const linkedWhileOpen =
        linked &&
        (closedAt == null || linkAt! < closedAt) &&
        linkAt! < (reachedVerification ? fvDoneAt : Infinity);
      const linkedBeforeVerification = linked && linkAt! < fvDoneAt;

      const rootCause = pick(problem.rootCauses);
      const report = pick(problem.reports);
      const hours = issueHours[index];

      if (linkedWhileOpen) {
        const total = entry!.steps.length;
        const followed = chance(0.9);
        const doneCount = reachedVerification
          ? followed
            ? total
            : Math.max(0, total - int(1, 2))
          : status === RepairStatus.IN_PROGRESS
            ? Math.floor(
                total *
                  Math.min(
                    1,
                    Math.max(
                      0,
                      (now - startAt) / Math.max(HOUR, fvAt - startAt),
                    ),
                  ),
              )
            : 0;
        const from = Math.max(startAt, linkAt!);
        const to = reachedVerification ? fvDoneAt : Math.min(now, fvAt);
        entry!.steps.forEach((text, i) => {
          const checked = i < doneCount;
          rows.steps.push({
            id: uuid(),
            repairIssueId: issueId,
            position: i + 1,
            text,
            checkedAt: checked
              ? new Date(
                  from + ((i + 1) / (total + 1)) * Math.max(0, to - from),
                )
              : null,
            checkedByEmail: checked ? worker : null,
          });
        });
      }

      // "What fixed it", written on the move to For verification
      let resolution: Partial<Prisma.RepairIssueCreateManyInput> = {};
      if (reachedVerification) {
        const note = linkedBeforeVerification
          ? chance(0.4)
            ? pick(problem.fixes)
            : null
          : pick(problem.fixes);
        resolution = {
          resolutionNote: note,
          hoursSpent: chance(0.88) ? hours : null,
          followedKnownFix: linkedBeforeVerification ? chance(0.9) : null,
          resolvedAt: new Date(fvDoneAt),
        };
      }

      // When an editor wrote the entry from a group, the issues it skipped were dismissed with it
      const straggler =
        !linked &&
        entry &&
        entry.activeFrom != null &&
        createdAt < entry.activeFrom &&
        entry.activeFrom <= now;

      rows.issues.push({
        id: issueId,
        repairTicketId: ticketId,
        description: `[${problem.category}] ${rootCause}: ${report}`,
        categoryId: categoryId.get(problem.category)!,
        knowledgeEntryId: linked ? entry!.id : null,
        ...resolution,
        suggestionDismissedAt: straggler ? new Date(entry.activeFrom!) : null,
        createdAt: new Date(createdAt + index),
        updatedAt: new Date(
          Math.max(
            createdAt,
            reachedVerification ? fvDoneAt : createdAt,
            linked ? linkAt! : createdAt,
          ),
        ),
      });
      issueMeta.push({
        id: issueId,
        ticketId,
        problem,
        entryId: linked ? entry!.id : null,
        createdAt,
        closed: !isOpen,
        cancelled: status === RepairStatus.CANCELLED,
      });
    });

    // Sent for verification, then returned by the Chief with what still needs work (M6)
    if (returned) {
      audit(
        ticketId,
        firstFvAt,
        worker,
        statusEvent(RepairStatus.IN_PROGRESS, RepairStatus.FOR_VERIFICATION),
      );
      audit(
        ticketId,
        returnAt,
        CHIEF.email,
        statusEvent(
          RepairStatus.FOR_VERIFICATION,
          RepairStatus.IN_PROGRESS,
          sendBackRemark,
        ),
      );
      lastChange = returnAt;
    }

    if (reachedVerification) {
      audit(
        ticketId,
        fvDoneAt,
        worker,
        statusEvent(
          RepairStatus.IN_PROGRESS,
          RepairStatus.FOR_VERIFICATION,
          remarks,
        ),
      );
      lastChange = fvDoneAt;
    }

    // ── Costs ──
    let partsCost: number | null = null;
    let laborCost: number | null = null;
    let isLumpSum = false;
    let ticketParts: Prisma.RepairPartCreateManyInput[] = [];
    if (costsIn) {
      const lines = problems.flatMap((p) =>
        p.parts
          .filter((part) => chance(part.p ?? 1))
          .map((part) => {
            const quantity = part.qty ? int(part.qty[0], part.qty[1]) : 1;
            const unitCost = peso(between(part.price[0], part.price[1]));
            return {
              description: part.name,
              unitCost,
              quantity,
              subtotal: unitCost * quantity,
            };
          }),
      );
      if (lines.length === 0) {
        const part = problems[0].parts[0];
        const unitCost = peso(between(part.price[0], part.price[1]));
        lines.push({
          description: part.name,
          unitCost,
          quantity: 1,
          subtotal: unitCost,
        });
      }
      const labourHours = issueHours.reduce((a, b) => a + b, 0);
      isLumpSum = chance(0.05);
      partsCost = isLumpSum
        ? peso(
            lines.reduce((s, l) => s + l.subtotal, 0) * between(1.05, 1.2),
            50,
          )
        : lines.reduce((s, l) => s + l.subtotal, 0);
      laborCost = peso(labourHours * between(380, 460), 50);
      ticketParts = isLumpSum
        ? []
        : lines.map((l, i) => ({
            id: uuid(),
            repairTicketId: ticketId,
            ...l,
            createdAt: new Date(costAt + i),
          }));
      audit(
        ticketId,
        costAt,
        ADMIN,
        costEvent(
          {
            partsCost: null,
            laborCost: null,
            totalCost: null,
            isLumpSum: false,
          },
          { partsCost, laborCost, totalCost: partsCost + laborCost, isLumpSum },
        ),
      );
      lastChange = costAt;
    }

    if (status === RepairStatus.CLOSED) {
      audit(
        ticketId,
        completeAt,
        ADMIN,
        statusEvent(RepairStatus.FOR_VERIFICATION, RepairStatus.CLOSED),
      );
      lastChange = completeAt;
    }
    if (status === RepairStatus.CANCELLED) {
      audit(
        ticketId,
        cancelAt,
        ADMIN,
        statusEvent(
          cancelFromProgress ? RepairStatus.IN_PROGRESS : RepairStatus.ASSIGNED,
          RepairStatus.CANCELLED,
          cancellationReason,
        ),
      );
      lastChange = cancelAt;
    }

    // A late invoice: unlocked, costs corrected, locked again by the save
    let unlockReason: string | null = null;
    const unlockAt = completeAt + between(1, 5) * DAY;
    if (
      status === RepairStatus.CLOSED &&
      partsCost != null &&
      laborCost != null &&
      unlockAt < now &&
      chance(0.03)
    ) {
      unlockReason = pick(UNLOCK_REASONS);
      const before = {
        partsCost,
        laborCost,
        totalCost: partsCost + laborCost,
        isLumpSum,
      };
      if (unlockReason.startsWith('Labor cost was encoded twice'))
        laborCost = peso(laborCost / 2, 50);
      else if (unlockReason.startsWith('Outside shop'))
        laborCost += peso(between(300, 800), 50);
      else if (ticketParts.length) {
        const first = ticketParts[0];
        first.unitCost = peso(Number(first.unitCost) * between(1.08, 1.25));
        first.subtotal = Number(first.unitCost) * first.quantity!;
        partsCost = ticketParts.reduce((s, p) => s + Number(p.subtotal), 0);
      } else partsCost = peso(partsCost * between(1.08, 1.2), 50);
      audit(ticketId, unlockAt, ADMIN, unlockEvent(unlockReason));
      const savedAt = unlockAt + between(5, 30) * 60_000;
      audit(
        ticketId,
        savedAt,
        ADMIN,
        costEvent(before, {
          partsCost,
          laborCost,
          totalCost: partsCost + laborCost,
          isLumpSum,
        }),
      );
      lastChange = savedAt;
    }
    rows.parts.push(...ticketParts);

    // ── Edits before work starts: a raised priority, a date moved by hand, or one of two
    // mechanics taken off the job ──
    let finalPriority = priority;
    const due = dueResult(ticketId, priority, createdAt);
    let dueAt = due.dueAt;
    let dueAtSource: DueSource = due.source;
    let edited: Edit | null = null;
    const editUntil = Math.min(startAt, closedAt ?? Infinity, now);
    const editAt =
      editUntil - createdAt > HOUR
        ? createdAt + between(0.2, 0.8) * (editUntil - createdAt)
        : null;
    const editKind = editAt == null ? 1 : random();
    if (editAt != null && editKind < 0.05 && priority !== 'CRITICAL') {
      const raised = raisePriority(
        ticketId,
        priority,
        createdAt,
        due.dueAt,
        editAt,
      );
      finalPriority = raised.priority;
      dueAt = raised.dueAt;
      dueAtSource = raised.dueAtSource;
      edited = raised.edit;
    } else if (editAt != null && editKind < 0.09) {
      const moved = moveDueByHand(ticketId, due.dueAt, editAt);
      dueAt = moved.dueAt;
      dueAtSource = moved.dueAtSource;
      edited = moved.edit;
    }
    let assigned = crew;
    if (editAt != null && crew.length === 2 && chance(0.25)) {
      const at = editAt + between(5, 30) * 60_000;
      if (at < editUntil) {
        const removal = removeMechanic(ticketId, crew[1], at);
        assigned = [crew[0]];
        if (isOpen) crew[1].openCount -= 1;
        if (!edited || at > edited.at) edited = removal;
      }
    }
    if (edited) lastChange = Math.max(lastChange, edited.at);

    rows.tickets.push({
      id: ticketId,
      repairNumber,
      repairStatus: status,
      priority: finalPriority,
      vehicleId: vehicle.id,
      driverId: driver?.id ?? null,
      garageId: garage.id,
      odometer: km,
      dueAt,
      dueAtSource,
      ...(edited && editStamp(edited)),
      // Returned by the Chief and not sent again yet: the "Sent back to me" list (spec 0027)
      sentBackAt:
        returned && status === RepairStatus.IN_PROGRESS
          ? new Date(returnAt)
          : null,
      reportedByUserId: VRMS_ADMIN.id,
      reportedByName: VRMS_ADMIN.name,
      // Whoever closes a ticket verified it (Admin today)
      ...(status === RepairStatus.CLOSED && {
        verifiedByUserId: VRMS_ADMIN.id,
        verifiedByName: VRMS_ADMIN.name,
        verifiedAt: new Date(completeAt),
      }),
      partsCost,
      laborCost,
      totalCost:
        partsCost != null && laborCost != null ? partsCost + laborCost : null,
      isLumpSum,
      cancellationReason,
      remarks,
      unlockReason,
      createdAt: new Date(createdAt),
      updatedAt: new Date(lastChange),
      // Set again from the newest audit row before writing (AC-15)
      lastActivityAt: new Date(lastChange),
      closedAt: closedAt ? new Date(closedAt) : null,
    });
    for (const c of assigned) {
      rows.assignments.push({
        id: uuid(),
        repairTicketId: ticketId,
        mechanicId: c.id,
        assignedAt: new Date(createdAt),
        assignedByUserId: VRMS_ADMIN.id,
        assignedByName: VRMS_ADMIN.name,
      });
    }
    counts[status]++;

    return { status, closedAt };
  }

  // One closed ticket from the last few days is unlocked right now, waiting for its fix
  const recent = shuffle(
    rows.tickets.filter(
      (t) =>
        t.repairStatus === RepairStatus.CLOSED && now - +t.closedAt! < 4 * DAY,
    ),
  )[0];
  if (recent) {
    const at = Math.min(now - HOUR, +recent.closedAt! + between(2, 20) * HOUR);
    recent.isUnlocked = true;
    recent.unlockReason = UNLOCK_REASONS[0];
    recent.updatedAt = new Date(at);
    audit(recent.id!, at, ADMIN, unlockEvent(UNLOCK_REASONS[0]));
  }

  // ── Live examples (spec 0031, AC-29) ──
  // The history makes send backs and edits now and then; these make sure today's queue shows
  // each one fresh on open tickets, so the bell has them read and unread and "Sent back to me"
  // has work in it
  type TicketRow = (typeof rows.tickets)[number];
  const crewOf = (t: TicketRow) =>
    rows.assignments
      .filter((a) => a.repairTicketId === t.id)
      .map((a) => crews.find((c) => c.id === a.mechanicId)!);
  const lastAuditAt = (t: TicketRow) =>
    Math.max(
      ...rows.audits
        .filter((a) => a.repairTicketId === t.id)
        .map((a) => +(a.createdAt as Date)),
    );
  /** A moment in the last day and a half, after everything already on the ticket. */
  const recentAfter = (t: TicketRow) =>
    Math.min(
      now - 5 * 60_000,
      Math.max(lastAuditAt(t) + 10 * 60_000, now - between(1, 36) * HOUR),
    );
  const touch = (t: TicketRow, at: number) => {
    t.updatedAt = new Date(Math.max(+(t.updatedAt as Date), at));
  };
  const used = new Set<string>();
  const take = (filter: (t: TicketRow) => boolean, n: number) => {
    const picked = shuffle(
      rows.tickets.filter((t) => !used.has(t.id!) && filter(t)),
    ).slice(0, n);
    for (const t of picked) used.add(t.id!);
    return picked;
  };
  const inProgressCount = (crewId: string) =>
    rows.assignments.filter(
      (a) =>
        a.mechanicId === crewId &&
        rows.tickets.find((t) => t.id === a.repairTicketId)?.repairStatus ===
          RepairStatus.IN_PROGRESS,
    ).length;

  // Sent back to a demo mechanic who has no other truck in progress (one at a time)
  for (const t of take(
    (t) =>
      t.repairStatus === RepairStatus.FOR_VERIFICATION &&
      crewOf(t).some((c) => c.demo) &&
      crewOf(t).every((c) => inProgressCount(c.id) === 0),
    2,
  )) {
    const at = recentAfter(t);
    audit(
      t.id!,
      at,
      CHIEF.email,
      statusEvent(
        RepairStatus.FOR_VERIFICATION,
        RepairStatus.IN_PROGRESS,
        pick(SEND_BACK_REMARKS),
      ),
    );
    t.repairStatus = RepairStatus.IN_PROGRESS;
    t.sentBackAt = new Date(at);
    touch(t, at);
    counts.FOR_VERIFICATION--;
    counts.IN_PROGRESS++;
  }
  const waiting = (t: TicketRow) =>
    t.repairStatus === RepairStatus.ASSIGNED && !t.editedAt;
  // A priority raised on a ticket logged in the last few days
  for (const t of take(
    (t) =>
      waiting(t) &&
      t.priority !== 'CRITICAL' &&
      t.dueAtSource !== 'MANUAL' &&
      now - +(t.createdAt as Date) < 3 * DAY,
    2,
  )) {
    const at = recentAfter(t);
    const raised = raisePriority(
      t.id!,
      t.priority as RepairPriority,
      +(t.createdAt as Date),
      t.dueAt as Date,
      at,
    );
    t.priority = raised.priority;
    t.dueAt = raised.dueAt;
    t.dueAtSource = raised.dueAtSource;
    Object.assign(t, editStamp(raised.edit));
    touch(t, raised.edit.at);
  }
  // A date moved by hand
  for (const t of take((t) => waiting(t) && t.dueAt != null, 2)) {
    const moved = moveDueByHand(t.id!, t.dueAt as Date, recentAfter(t));
    t.dueAt = moved.dueAt;
    t.dueAtSource = moved.dueAtSource;
    Object.assign(t, editStamp(moved.edit));
    touch(t, moved.edit.at);
  }
  // One of two mechanics taken off (any open ticket), a demo mechanic when one is on it
  let removals = 0;
  for (const t of take(
    (t) =>
      !t.editedAt &&
      (t.repairStatus === RepairStatus.ASSIGNED ||
        t.repairStatus === RepairStatus.IN_PROGRESS) &&
      crewOf(t).length === 2,
    2,
  )) {
    const crewHere = crewOf(t);
    const off =
      crewHere.find((c) => c.demo && c.email !== CHIEF.email) ?? crewHere[1];
    const edit = removeMechanic(t.id!, off, recentAfter(t));
    rows.assignments = rows.assignments.filter(
      (a) => !(a.repairTicketId === t.id && a.mechanicId === off.id),
    );
    off.openCount -= 1;
    Object.assign(t, editStamp(edit));
    touch(t, edit.at);
    removals++;
  }
  // Not enough two mechanic tickets today: a ticket logged with a second mechanic from the same
  // garage, whom the Chief then took off (the create assigned them, so no assignment row stays).
  // Every seed has open Assigned tickets, so the bell always has this type (AC-29)
  for (const t of take(
    (t) =>
      !t.editedAt &&
      t.repairStatus === RepairStatus.ASSIGNED &&
      crewOf(t).length === 1,
    Math.max(0, 2 - removals),
  )) {
    const [kept] = crewOf(t);
    const sameGarage = crews.filter(
      (c) => c.garage === kept.garage && c.id !== kept.id,
    );
    if (!sameGarage.length) continue;
    const off =
      sameGarage.find((c) => c.demo && c.email !== CHIEF.email) ??
      pick(sameGarage);
    const edit = removeMechanic(t.id!, off, recentAfter(t));
    Object.assign(t, editStamp(edit));
    touch(t, edit.at);
  }

  // lastActivityAt is the newest audit row's time, as the API keeps it (spec 0010, AC-10)
  const newest = new Map<string, number>();
  for (const a of rows.audits) {
    const at = +(a.createdAt as Date);
    if (at > (newest.get(a.repairTicketId!) ?? 0))
      newest.set(a.repairTicketId!, at);
  }
  for (const t of rows.tickets) t.lastActivityAt = new Date(newest.get(t.id!)!);

  // statusChangedAt is the newest audit row that changed repairStatus, else the creation time (spec 0015, AC-7)
  const statusAt = new Map<string, number>();
  for (const a of rows.audits) {
    const changesStatus = (a.changes as { field: string }[]).some(
      (c) => c.field === 'repairStatus',
    );
    const at = +(a.createdAt as Date);
    if (changesStatus && at > (statusAt.get(a.repairTicketId!) ?? 0))
      statusAt.set(a.repairTicketId!, at);
  }
  for (const t of rows.tickets)
    t.statusChangedAt = statusAt.has(t.id!)
      ? new Date(statusAt.get(t.id!)!)
      : new Date(t.createdAt as Date);

  // workStartedAt is the first move into IN_PROGRESS or OUTSOURCED, the same rule as the spec 0018
  // backfill; without it every photo on a started ticket would land in Before (spec 0018, AC-1)
  const startedAt = new Map<string, number>();
  for (const a of rows.audits) {
    const starts = (a.changes as { field: string; after?: unknown }[]).some(
      (c) =>
        c.field === 'repairStatus' &&
        (c.after === 'IN_PROGRESS' || c.after === 'OUTSOURCED'),
    );
    const at = +(a.createdAt as Date);
    if (starts && at < (startedAt.get(a.repairTicketId!) ?? Infinity))
      startedAt.set(a.repairTicketId!, at);
  }
  for (const t of rows.tickets)
    t.workStartedAt = startedAt.has(t.id!)
      ? new Date(startedAt.get(t.id!)!)
      : null;

  // ── Mechanic suggestions still waiting for an editor ──
  const recentIssue = (match: (m: IssueMeta) => boolean) =>
    shuffle(
      issueMeta.filter((m) => match(m) && now - m.createdAt < 60 * DAY),
    )[0];
  const demoEmails = crews
    .filter((c) => c.demo && c.email)
    .map((c) => c.email!);
  const entryByName = new Map([...entries.values()].map((e) => [e.name, e]));
  const suggestions: Prisma.KnowledgeSuggestionCreateManyInput[] = [];
  for (const s of CHANGE_SUGGESTIONS.slice(0, 3)) {
    const entry = entryByName.get(s.entry)!;
    suggestions.push({
      id: uuid(),
      kind: 'CHANGE',
      entryId: entry.id,
      repairIssueId: recentIssue((m) => m.entryId === entry.id)?.id ?? null,
      body: s.body,
      createdByEmail: pick(demoEmails),
      createdAt: new Date(duringShopHours(now - between(1, 20) * DAY)),
    });
  }
  NEW_ENTRY_SUGGESTIONS.forEach((body, i) => {
    const key = i === 0 ? 'cargo-door' : 'aircon';
    suggestions.push({
      id: uuid(),
      kind: 'NEW_ENTRY',
      repairIssueId:
        recentIssue((m) => m.problem.key === key && !m.entryId)?.id ?? null,
      body,
      createdByEmail: pick(demoEmails),
      createdAt: new Date(duringShopHours(now - between(1, 12) * DAY)),
    });
  });

  // The chief already dismissed the horn group; aircon and cargo doors stay as live suggestions
  const dismissedAt = new Date(duringShopHours(now - 3 * DAY));
  const hornIds = new Set(
    issueMeta
      .filter(
        (m) =>
          m.problem.key === 'horn' &&
          !m.entryId &&
          !m.cancelled &&
          +m.createdAt < +dismissedAt,
      )
      .map((m) => m.id),
  );
  for (const issue of rows.issues)
    if (hornIds.has(issue.id!)) issue.suggestionDismissedAt = dismissedAt;

  // ── Write ──
  const chunked = async <T>(
    items: T[],
    size: number,
    write: (part: T[]) => Promise<unknown>,
  ) => {
    for (let i = 0; i < items.length; i += size)
      await write(items.slice(i, i + size));
  };
  await chunked(rows.tickets, 500, (data) =>
    prisma.repairTicket.createMany({ data }),
  );
  await chunked(rows.assignments, 1000, (data) =>
    prisma.ticketAssignment.createMany({ data }),
  );
  await chunked(rows.issues, 500, (data) =>
    prisma.repairIssue.createMany({ data }),
  );
  await chunked(rows.steps, 1000, (data) =>
    prisma.repairIssueStep.createMany({ data }),
  );
  await chunked(rows.parts, 1000, (data) =>
    prisma.repairPart.createMany({ data }),
  );
  await chunked(rows.audits, 1000, (data) =>
    prisma.auditLog.createMany({ data }),
  );
  await prisma.knowledgeSuggestion.createMany({ data: suggestions });

  const linked = rows.issues.filter((i) => i.knowledgeEntryId).length;
  console.log(
    `  ${rows.tickets.length} tickets: ${counts.CLOSED} closed, ${counts.CANCELLED} cancelled, ` +
      `${counts.ASSIGNED} assigned, ${counts.IN_PROGRESS} in progress, ${counts.FOR_VERIFICATION} for verification`,
  );
  console.log(
    `  ${rows.issues.length} issues (${linked} linked to a known fix), ${rows.steps.length} checklist steps, ` +
      `${rows.parts.length} parts lines, ${rows.audits.length} audit rows, ${suggestions.length} open suggestions\n`,
  );
}
