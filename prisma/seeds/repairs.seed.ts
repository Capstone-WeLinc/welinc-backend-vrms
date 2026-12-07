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
  HOLD_NOTES,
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
  crewSizes,
  daysUntilNextVisit,
  FleetTruck,
  OpenStatus,
  problemWeight,
} from './fleet';
import { SeededEntry } from './knowledge.seed';
import {
  type OpenedReferral,
  type ReferralPlan,
  workOrderNumber,
} from './integrations.seed';
import {
  computeDueAt,
  decimalHours,
  dueReason,
  type DueSettings,
} from '../../src/modules/vrms/due-dates';
import { SETTINGS_CATALOG } from '../../src/settings/catalog';
import {
  CHIEF,
  MANIFEST_PEOPLE,
  seedActor,
  vrmsRole,
  VRMS_ADMIN,
} from './shared-ids';
import {
  AuditEventData,
  costEvent,
  createdEvent,
  dueDateEvent,
  garageEvent,
  knowledgeLinkEvent,
  mechanicsChangedEvent,
  referralOpenedEvent,
  statusEvent,
  statusOverrideEvent,
  unlockEvent,
} from '../../src/modules/vrms/audit-events';
import { ticketTotal } from '../../src/modules/vrms/ticket-total';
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
  manilaHour,
  manilaYearAgo,
  peso,
  pick,
  quarter,
  random,
  shuffle,
  subtractWorkHours,
  uuid,
  weighted,
} from './random';
import {
  CHIEF_CREW,
  DEMO_MECHANICS,
  showcaseSlots,
  type Slot,
} from './showcase';

// Plays out each linked truck's repair history over the last 12 months (spec 0032), in order, so
// tickets never overlap on one truck and odometers only go up and stay below today's VMMS
// reading. Past tickets are all finished; the trucks in the shop today (AC-8) each have one open
// ticket in AC-9's fixed status order, built back from that status. Every change writes the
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

// Spec 0032, AC-8b: home garage of the mechanics who have a demo login. They count in that
// garage's crew; the other mechanics fill the remaining places in people.json id order
const HOME_GARAGE: Record<string, string> = {
  'mech.juan@welinc.com': 'Sta. Rosa',
  'mech.pedro@welinc.com': 'Sta. Rosa',
  'mech.rommel@welinc.com': 'Marikina',
  'mech.isabel@welinc.com': 'Pulilan',
  'mech.carl@welinc.com': 'Pulilan',
};

// AC-8b and AC-19a: each garage's chief assigns, sends back and verifies its tickets, and sits
// on no crew. A garage missing here falls back to vrms.chief
const CHIEF_AT: Record<string, string> = {
  'Sta. Rosa': 'vrms.chief@welinc.com',
  Marikina: 'vrms.chief2@welinc.com',
  Pulilan: 'vrms.chief3@welinc.com',
};
const chiefOf = (garage: string) => CHIEF_AT[garage] ?? CHIEF.email;
/**
 * Who assigns and verifies a ticket: its garage's chief, unless that chief is on the crew. Nobody
 * verifies their own work, so then another garage's chief does.
 */
const chiefFor = (garage: string, crewEmails: (string | null)[]) => {
  const own = chiefOf(garage);
  if (!crewEmails.includes(own)) return own;
  return Object.values(CHIEF_AT).find((e) => e !== own) ?? CHIEF.email;
};

type Crew = {
  id: string;
  name: string;
  email: string | null;
  garage: string;
  demo: boolean;
  busyUntil: number;
  /** Already working a truck: one In progress job at a time. */
  inProgress: boolean;
  /** How much work this person draws: close to even, a couple carry a bit more. */
  activity: number;
};

/**
 * A ticket's timeline. History tickets play it forward from their open time and always finish;
 * a ticket open today is built back from its status (AC-9), so the same day gives the same
 * statuses whatever the minute.
 */
type Plan = {
  status: RepairStatus;
  createdAt: number;
  /** The chief's assignment (move M1), null while Open. */
  assignAt: number | null;
  startAt: number | null;
  /** Holds (M7), each ended by M8 at `until`; null while still On hold. */
  holds: { at: number; until: number | null; note: string }[];
  /** The first send for verification, when the chief sent it back (M6) at `returnAt`. */
  firstFvAt: number | null;
  returnAt: number | null;
  fvAt: number | null;
  costAt: number | null;
  completeAt: number | null;
  cancelAt: number | null;
  cancelFrom: RepairStatus | null;
};

/** History examples the year must hold at least once (AC-9) and the bell needs (spec 0031). */
type Example = 'hold' | 'sentBack' | 'cancel' | 'raise' | 'dueMove' | 'removal';
/** The bell keeps 45 days, so these are made in the last 40. */
const RECENT_DAYS = 40;
const ANY_TIME: readonly Example[] = ['hold', 'cancel'];

/** Why the showcase's late jobs are late: they are still waiting for a part. */
const LATE_REASON =
  'Set to the supplier’s delivery promise for the part; it has not arrived yet.';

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

/** A showcase ticket as built, for the seeds that add to it (transfers). */
export type ShowcaseTicket = {
  ticketId: string;
  state: Slot['state'];
  mechanicIds: string[];
};

/** An approved handoff already played into a ticket's history; transfers writes its rows. */
export type Handoff = {
  ticketId: string;
  fromId: string;
  toId: string;
  chiefEmail: string;
  requestedAt: number;
  decidedAt: number;
};

export type RepairStory = {
  opened: Map<number, OpenedReferral>;
  showcase: ShowcaseTicket[];
  handoffs: Handoff[];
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
    /** The real clock: "due today" means the day of the reseed, also outside shop hours. */
    clock?: number;
    vehicles: FleetTruck[];
    drivers: SeededDriver[];
    entries: Map<string, SeededEntry>;
    categoryId: Map<string, string>;
    /** AC-16: accepted referrals, each opening the truck's first ticket from its date. */
    referrals: ReferralPlan[];
  },
): Promise<RepairStory> {
  const showcase: ShowcaseTicket[] = [];
  const handoffs: Handoff[] = [];
  const opened = new Map<number, OpenedReferral>();
  const { now, entries, categoryId } = ctx;
  console.log(
    `Simulating 12 months of repair history on ${ctx.vehicles.length} linked trucks...`,
  );

  const garages = new Map(
    (
      await prisma.garage.findMany({
        where: { isActive: true, deletedAt: null },
        orderBy: { name: 'asc' },
      })
    ).map((g) => [g.name, g]),
  );
  // Spec 0030: the hours each due date is worked out from (the migration's starting hours)
  const categoryHours = new Map(
    (await prisma.issueCategory.findMany({ orderBy: { name: 'asc' } })).map(
      (c) => [c.id, { name: c.name, hours: decimalHours(c.fixHours) }],
    ),
  );
  const entryHours = new Map(
    (
      await prisma.knowledgeEntry.findMany({
        select: { id: true, estimatedHours: true },
        orderBy: { id: 'asc' },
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

  // ── Crews (AC-8b) ────────────────────────────────────────────────────────
  // The active people.json people with the VRMS Mechanic role, in people.json id order (the
  // state accounts get no work, chiefs sit on no crew)
  const mechanicRows = new Map(
    (
      await prisma.mechanic.findMany({
        where: { isActive: true },
        orderBy: { authUserId: 'asc' },
      })
    ).map((m) => [m.authUserId, m]),
  );
  const mechanics = MANIFEST_PEOPLE.filter(
    (p) =>
      vrmsRole(p) === 'MECHANIC' && p.state === 'active' && p.group !== 'state',
  )
    .map((p) => mechanicRows.get(p.id))
    .filter((m): m is NonNullable<typeof m> => !!m);
  const garageNames = [...garages.keys()];
  const truckGarages = [...new Set(ctx.vehicles.map((t) => t.garage))].sort();
  const homeOf = (email: string | null) => {
    const home = email ? HOME_GARAGE[email] : undefined;
    return home && truckGarages.includes(home) ? home : undefined;
  };
  for (const [email, home] of Object.entries(HOME_GARAGE)) {
    if (!truckGarages.includes(home)) {
      console.log(
        `  Warning: ${email}'s home garage ${home} has no linked trucks, so they fill places like the others`,
      );
    }
  }
  const demoAt = new Map<string, number>();
  for (const m of mechanics) {
    const home = homeOf(m.email);
    if (home) demoAt.set(home, (demoAt.get(home) ?? 0) + 1);
  }
  const places = crewSizes(ctx.vehicles, mechanics.length, demoAt);
  const crews: Crew[] = [];
  const member = (
    m: (typeof mechanics)[number],
    garage: string,
    demo: boolean,
  ) =>
    crews.push({
      id: m.id,
      name: m.name,
      email: m.email,
      garage,
      demo,
      busyUntil: 0,
      inProgress: false,
      activity: chance(0.2) ? between(1.3, 1.6) : between(0.85, 1.15),
    });
  for (const m of mechanics) {
    const home = homeOf(m.email);
    if (home) member(m, home, true);
  }
  const rest = mechanics.filter((m) => !homeOf(m.email));
  for (const g of truckGarages) {
    while (
      rest.length &&
      crews.filter((c) => c.garage === g).length < (places.get(g) ?? 0)
    )
      member(rest.shift()!, g, false);
  }
  // The garage chief of the showcase's crew work sits outside `crews`, so the other draws stay as
  // they were; the chief's Mechanic row already exists
  const chiefRow = [...mechanicRows.values()].find(
    (m) => m.email === CHIEF_CREW,
  );
  const chiefCrew: Crew | undefined = chiefRow && {
    id: chiefRow.id,
    name: chiefRow.name,
    email: chiefRow.email,
    garage: Object.keys(CHIEF_AT).find((g) => CHIEF_AT[g] === CHIEF_CREW)!,
    demo: false,
    busyUntil: 0,
    inProgress: false,
    activity: 1,
  };
  let chiefClosed = false;
  // Spec 0040, AC-7: each crew member's home garage is their crew's, and each garage's chief's is
  // the garage they run
  for (const m of crews) {
    await prisma.mechanic.update({
      where: { id: m.id },
      data: { garageId: garages.get(m.garage)!.id },
    });
  }
  for (const [name, email] of Object.entries(CHIEF_AT)) {
    const garageId = garages.get(name)?.id;
    if (garageId) {
      await prisma.mechanic.updateMany({
        where: { email },
        data: { garageId },
      });
    }
  }
  const crewGarages = truckGarages.filter((g) =>
    crews.some((c) => c.garage === g),
  );
  console.log(
    `  Crews: ${crewGarages.map((g) => `${g} ${crews.filter((c) => c.garage === g).length}`).join(', ')}`,
  );

  // Each truck has a regular driver from its garage. people.json has no garage, so the drivers are
  // spread over the garages that hold trucks, in id order (the same on every reseed)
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
  type DueSource = 'PRIORITY' | 'ISSUE_TYPE' | 'MANUAL' | 'OUTSOURCE';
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

  /** Spec 0019: the garage's Chief takes one mechanic off the job. */
  const removeMechanic = (
    ticketId: string,
    off: { name: string },
    at: number,
    garage: string,
  ): Edit => {
    const by = chiefOf(garage);
    audit(ticketId, at, by, mechanicsChangedEvent('removed', [off.name]));
    return { at, email: by };
  };

  const windowStart = manilaYearAgo(now);
  const today = windowStart + Math.floor((now - windowStart) / DAY) * DAY;
  const midnight = (t: number) => t - manilaHour(t) * HOUR;
  const busiest = busiestGarage(ctx.vehicles);
  const workDays = ((today - windowStart) / DAY) * (6 / 7);

  // Waits in working hours for a free bay and mechanic, by priority
  const QUEUE: Record<RepairPriority, [number, number]> = {
    CRITICAL: [0.25, 2],
    HIGH: [1, 10],
    MEDIUM: [3, 20],
    LOW: [6, 36],
  };
  const blankPlan = (createdAt: number): Plan => ({
    status: RepairStatus.OPEN,
    createdAt,
    assignAt: null,
    startAt: null,
    holds: [],
    firstFvAt: null,
    returnAt: null,
    fvAt: null,
    costAt: null,
    completeAt: null,
    cancelAt: null,
    cancelFrom: null,
  });
  /** The chief assigns within the hour, never after `before`. */
  const assignAfter = (createdAt: number, before = Infinity) =>
    Math.min(
      addWorkHours(createdAt, between(0.1, 1)),
      createdAt + (before - createdAt) / 2,
    );
  /** A moment between two times, kept a little away from both ends. */
  const inside = (from: number, to: number, share: number) =>
    from + Math.max(0, to - from) * share;

  /**
   * AC-9: an open ticket built back from its status, in working shop hours before now (9 working
   * hours make a working day): its open time and every move the table names.
   */
  const openPlan = (status: OpenStatus): Plan => {
    const ago = (hours: number) => subtractWorkHours(now, hours);
    if (status === 'OPEN') {
      return blankPlan(ago(between(0.25, 4)));
    }
    if (status === 'ASSIGNED') {
      const createdAt = ago(between(0.5, 9));
      return {
        ...blankPlan(createdAt),
        status: RepairStatus.ASSIGNED,
        assignAt: assignAfter(createdAt, now),
      };
    }
    if (status === 'IN_PROGRESS') {
      const createdAt = ago(between(9, 27));
      const assignAt = assignAfter(createdAt, now);
      return {
        ...blankPlan(createdAt),
        status: RepairStatus.IN_PROGRESS,
        assignAt,
        startAt: Math.min(
          addWorkHours(assignAt, between(0.25, 3)),
          inside(assignAt, now, 0.4),
        ),
      };
    }
    if (status === 'ON_HOLD') {
      const back = between(27, 72);
      const createdAt = ago(back);
      const holdAt = ago(between(9, Math.min(36, back - 4)));
      const assignAt = assignAfter(createdAt, holdAt);
      return {
        ...blankPlan(createdAt),
        status: RepairStatus.ON_HOLD,
        assignAt,
        startAt: Math.min(
          addWorkHours(assignAt, between(0.25, 4)),
          inside(assignAt, holdAt, 0.4),
        ),
        holds: [{ at: holdAt, until: null, note: pick(HOLD_NOTES) }],
      };
    }
    // FOR_VERIFICATION: worked, then sent within the last working day
    const createdAt = ago(between(18, 45));
    const fvAt = ago(between(0.25, 9));
    const assignAt = assignAfter(createdAt, fvAt);
    return {
      ...blankPlan(createdAt),
      status: RepairStatus.FOR_VERIFICATION,
      assignAt,
      startAt: Math.min(
        addWorkHours(assignAt, between(0.25, 4)),
        inside(assignAt, fvAt, 0.3),
      ),
      fvAt,
    };
  };

  /** A past ticket played forward from its open time: it always ends Closed or Cancelled. */
  const forwardPlan = (
    createdAt: number,
    priority: RepairPriority,
    workHours: number,
    want: (e: Example) => boolean,
  ): Plan => {
    const assignAt = assignAfter(createdAt);
    const startAt = addWorkHours(assignAt, between(...QUEUE[priority]));
    const cancels = want('cancel') || chance(0.05);
    if (cancels) {
      const fromProgress = chance(0.3);
      return {
        ...blankPlan(createdAt),
        status: RepairStatus.CANCELLED,
        assignAt,
        startAt: fromProgress ? startAt : null,
        cancelAt: addWorkHours(
          fromProgress ? startAt : assignAt,
          between(0.5, 12),
        ),
        cancelFrom: fromProgress
          ? RepairStatus.IN_PROGRESS
          : RepairStatus.ASSIGNED,
      };
    }
    // Waiting for parts: often filed as a hold (M7, then M8), rarely two
    const partsWait = chance(0.3) ? between(1, 5) * DAY : 0;
    const held =
      want('hold') || (partsWait > 0 && chance(0.35)) || chance(0.03);
    const holds: Plan['holds'] = [];
    let t = startAt;
    if (held) {
      const count = chance(0.12) ? 2 : 1;
      const wait = partsWait || between(1, 3) * DAY;
      for (let i = 0; i < count; i++) {
        const at = addWorkHours(t, between(0.5, Math.max(0.75, workHours / 2)));
        const until = addWorkHours(at + wait / count, 0.25);
        holds.push({ at, until, note: pick(HOLD_NOTES) });
        t = until;
      }
    }
    const firstFvAt = addWorkHours(
      t + (held ? 0 : partsWait),
      held ? workHours * 0.6 : workHours,
    );
    // Now and then the Chief's check sends the job back (move M6) and the crew sends it again
    const sentBack = want('sentBack') || chance(0.07);
    const returnAt = sentBack ? addWorkHours(firstFvAt, between(0.5, 6)) : null;
    const fvAt = returnAt ? addWorkHours(returnAt, between(1, 6)) : firstFvAt;
    const costAt = addWorkHours(fvAt, between(0.5, 8));
    return {
      ...blankPlan(createdAt),
      status: RepairStatus.CLOSED,
      assignAt,
      startAt,
      holds,
      firstFvAt: returnAt ? firstFvAt : null,
      returnAt,
      fvAt,
      costAt,
      completeAt: addWorkHours(costAt, between(0.5, 12)),
    };
  };

  /** A showcase ticket's timeline: a state of AC-9, or one of the demo's variants of it. */
  const showcasePlan = (state: Slot['state']): Plan => {
    if (state === 'DUE_TODAY' || state === 'DUE_LATER' || state === 'LATE') {
      return openPlan('ASSIGNED');
    }
    if (state !== 'SENT_BACK') return openPlan(state);
    const createdAt = subtractWorkHours(now, between(18, 36));
    const returnAt = subtractWorkHours(now, between(1, 6));
    const firstFvAt = subtractWorkHours(returnAt, between(1, 4));
    const assignAt = assignAfter(createdAt, firstFvAt);
    return {
      ...blankPlan(createdAt),
      status: RepairStatus.IN_PROGRESS,
      assignAt,
      startAt: Math.min(
        addWorkHours(assignAt, between(0.25, 3)),
        inside(assignAt, firstFvAt, 0.3),
      ),
      firstFvAt,
      returnAt,
    };
  };

  // The demo showcase takes each garage's first trucks by plate; one more truck waits unassigned
  const openPlans = new Map<string, { plan: Plan; slot?: Slot }>();
  for (const garage of truckGarages) {
    const here = ctx.vehicles.filter((t) => t.garage === garage);
    showcaseSlots(garage, here.length).forEach((slot, i) => {
      openPlans.set(here[i].vehicle.id, {
        plan: showcasePlan(slot.state),
        slot,
      });
    });
  }
  const spare = [...ctx.vehicles]
    .reverse()
    .find((t) => t.garage === busiest && !openPlans.has(t.vehicle.id));
  if (spare) openPlans.set(spare.vehicle.id, { plan: openPlan('OPEN') });

  // What each demo login still needs in its recent history, for its inbox: a cancelled job, a
  // job it was taken off, and a handoff of its own that was approved
  type DemoNeed = 'cancel' | 'removed' | 'handedOff' | 'closed';
  const needs = new Map<string, Set<DemoNeed>>(
    DEMO_MECHANICS.map((email) => [
      email,
      new Set<DemoNeed>(['cancel', 'removed', 'handedOff', 'closed']),
    ]),
  );
  // And what each is handed on a showcase ticket, from a mate who asked to be let off
  const received = new Set<string>();
  const needing = (garage: string, need: DemoNeed) =>
    crews.find(
      (c) => c.garage === garage && c.email && needs.get(c.email)?.has(need),
    );

  const owed = new Set<Example>([
    'hold',
    'sentBack',
    'cancel',
    'raise',
    'dueMove',
    'removal',
  ]);

  for (const truck of ctx.vehicles) {
    const { vehicle } = truck;
    const todays = openPlans.get(vehicle.id);
    const open = todays?.plan;
    // AC-5a and AC-8a: the history ends at today's VMMS odometer, so it starts that many working
    // days back; a low kilometre truck drives less a day, so it never starts below 0
    const todayKm = vehicle.odometer;
    const kmPerDay = Math.min(
      truck.kmPerDay,
      Math.floor(todayKm / Math.max(1, workDays)),
    );
    // Counted from Manila midnight today, so two runs on one day give the same kilometres (AC-7)
    const startKm = Math.max(0, todayKm - Math.round(kmPerDay * workDays));
    // Always below today's reading: the truck kept driving after each visit
    const capAt = (at: number) =>
      Math.max(
        startKm,
        todayKm -
          1 -
          Math.round(kmPerDay * (Math.max(0, today - at) / DAY) * 0.5),
      );
    let km = startKm;
    const drive = (to: number, days: number) => {
      const next =
        km + Math.round(kmPerDay * days * (6 / 7) * between(0.85, 1.15));
      km = Math.max(km, Math.min(next, capAt(to)));
    };
    const regular = pick(driversAt(truck.garage)) as Driver | undefined;
    // Every past ticket finishes before this: today, or the day its open ticket opened
    const limit = open ? midnight(open.createdAt) : today;

    // AC-6: the year starts partway through a truck's gap between visits, so its first visit lands
    // in the window's first weeks; nothing is dated before the window
    let t =
      windowStart -
      between(0.2, 0.9) * daysUntilNextVisit(truck, busiest, windowStart) * DAY;
    let freeSince = windowStart; // when the truck last left the shop

    for (;;) {
      const gapDays = daysUntilNextVisit(truck, busiest, t);
      t += gapDays * DAY;
      if (t >= limit) break;
      if (t < windowStart) continue;
      const createdAt = duringShopHours(t);
      if (createdAt >= limit) break;
      drive(createdAt, gapDays);
      const referral = ctx.referrals.find(
        (r) =>
          r.vehicleId === vehicle.id &&
          !opened.has(r.spec.n) &&
          r.at <= createdAt,
      );
      const closedAt = buildTicket({
        truck,
        createdAt,
        km,
        regular,
        limit,
        referral,
      });
      if (closedAt == null) break;
      t = closedAt;
      freeSince = closedAt;
    }

    if (open) {
      drive(open.createdAt, (open.createdAt - freeSince) / DAY);
      buildTicket({
        truck,
        createdAt: open.createdAt,
        km,
        regular,
        open,
        slot: todays?.slot,
      });
    }
  }

  /** A known fix that is active at `at`, so its checklist can be copied. */
  function hasFix(key: string, at: number) {
    const entry = entries.get(key);
    return (
      !!entry &&
      entry.steps.length > 1 &&
      entry.activeFrom != null &&
      entry.activeFrom <= at &&
      (entry.inactiveFrom == null || at < entry.inactiveFrom)
    );
  }

  /**
   * Builds one ticket and its rows. A past ticket that would not finish before `limit` is not
   * built (null); an open one follows `open`, its plan built back from its status.
   */
  function buildTicket(args: {
    truck: FleetTruck;
    createdAt: number;
    km: number;
    regular: Driver | undefined;
    limit?: number;
    open?: Plan;
    slot?: Slot;
    referral?: ReferralPlan;
  }): number | null {
    const { truck, createdAt, km, slot } = args;
    const { vehicle } = truck;
    // Counted from Manila midnight today, so the same day gives the same problems (AC-7)
    const daysAgo = (today - createdAt) / DAY;
    const recent = !args.open && createdAt >= today - RECENT_DAYS * DAY;
    const want = (e: Example) =>
      owed.has(e) &&
      (recent || (ANY_TIME.includes(e) && daysAgo < 120)) &&
      // A forced cancel waits until nothing else is owed, since a cancelled job has no hold,
      // send back or edits to show
      (e !== 'cancel' || owed.size === 1);

    // ── What is wrong ──
    const possible = PROBLEMS.filter(
      (p) =>
        p.weight > 0 &&
        (!p.recentDays || daysAgo <= p.recentDays) &&
        (!p.beforeDaysAgo || daysAgo >= p.beforeDaysAgo) &&
        (!slot || hasFix(p.key, createdAt)),
    );
    const issueCount = weighted([1, 2, 3], (n) =>
      n === 1 ? 78 : n === 2 ? 18 : 4,
    );
    // A referral's ticket carries the problems VMMS found (AC-16)
    const problems: Problem[] = args.referral
      ? args.referral.spec.problems.map((key) =>
          PROBLEMS.find((p) => p.key === key)!,
        )
      : [];
    while (!args.referral && problems.length < issueCount) {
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
    // A truck in the shop today is at its own garage; a past one now and then at another
    const others = crewGarages.filter((g) => g !== truck.garage);
    const garageName =
      args.open || chance(0.92) || !others.length ? truck.garage : pick(others);
    const garage = garages.get(garageName)!;
    const pool = driversAt(truck.garage);
    // A ticket from a referral has no driver: VMMS sent the truck, no driver brought it in
    const driver: Driver | undefined = args.referral
      ? undefined
      : args.regular && pool.includes(args.regular) && chance(0.75)
        ? args.regular
        : pick(pool);

    // ── Timeline ──
    const issueHours = problems.map((p) =>
      quarter(around(p.laborHours[0], p.laborHours[1])),
    );
    const totalHours = issueHours.reduce((a, b) => a + b, 0);
    const atGarage = crews.filter((c) => c.garage === garageName);
    const crewSize =
      !slot &&
      atGarage.length >= 2 &&
      ((want('removal') && !args.open) || (totalHours > 4 && chance(0.45)))
        ? 2
        : 1;
    const workHours = totalHours / (crewSize === 2 ? 1.6 : 1);
    // A demo login still owed a cancelled job gets the next recent one at its garage
    const cancelFor = recent ? needing(garageName, 'cancel') : undefined;
    const plan =
      args.open ??
      forwardPlan(
        createdAt,
        priority,
        workHours,
        (e) => (e === 'cancel' && !!cancelFor) || want(e),
      );
    const { status } = plan;
    const isOpen =
      status !== RepairStatus.CLOSED && status !== RepairStatus.CANCELLED;
    const closedAt = plan.completeAt ?? plan.cancelAt;
    if (!args.open && (closedAt == null || closedAt >= args.limit!)) {
      return null;
    }
    const startAt = plan.startAt;
    const reachedProgress = startAt != null;
    const reachedVerification = plan.fvAt != null;
    const fvDoneAt = plan.fvAt ?? Infinity;
    const returned = plan.returnAt != null;
    const costsIn = plan.costAt != null;
    // While still working, the checklist has got this far (On hold: up to the hold)
    const workedUntil = plan.holds.find((h) => h.until == null)?.at ?? now;

    // ── Crew ──
    // Today's open work goes to the garage's demo logins first, by email, so they have live
    // work (AC-8b); one In progress truck at a time. Past work: whoever was free, close to even
    const working = status === RepairStatus.IN_PROGRESS;
    const crew: Crew[] = [];
    if (slot) {
      for (const email of slot.crew) {
        const c = [...atGarage, ...(chiefCrew ? [chiefCrew] : [])].find(
          (x) => x.email === email,
        );
        if (c) crew.push(c);
      }
    }
    // The chief also did one job of the last two weeks, closed and verified by another chief
    if (
      chiefCrew &&
      !chiefClosed &&
      !slot &&
      status === RepairStatus.CLOSED &&
      garageName === chiefCrew.garage &&
      now - closedAt! < 14 * DAY &&
      !crew.length
    ) {
      crew.push(chiefCrew);
      chiefClosed = true;
    }
    if (!crew.length && plan.assignAt != null && atGarage.length) {
      const canTake = (c: Crew) => !(working && c.inProgress);
      const candidates = isOpen
        ? atGarage.filter(canTake)
        : atGarage.filter((c) => c.busyUntil <= createdAt);
      const from = candidates.length >= crewSize ? candidates : atGarage;
      const demos = isOpen
        ? from
            .filter((c) => c.demo)
            .sort((a, b) => (a.email ?? '').localeCompare(b.email ?? ''))
        : [];
      if (status === RepairStatus.CANCELLED && cancelFor) {
        crew.push(cancelFor);
        needs.get(cancelFor.email!)!.delete('cancel');
      }
      // And a recent job of theirs that was verified, for the inbox
      const closer =
        status === RepairStatus.CLOSED &&
        now - closedAt! < RECENT_DAYS * DAY &&
        !crew.length
          ? needing(garageName, 'closed')
          : undefined;
      if (closer) {
        crew.push(closer);
        needs.get(closer.email!)!.delete('closed');
      }
      while (crew.length < Math.min(crewSize, from.length)) {
        const left = from.filter((c) => !crew.includes(c));
        const demo = demos.find((c) => !crew.includes(c));
        crew.push(demo ?? weighted(left, (c) => c.activity));
      }
      for (const c of crew) {
        if (isOpen) {
          if (working) c.inProgress = true;
        } else {
          c.busyUntil = closedAt!;
        }
      }
    }
    const chief = chiefFor(
      garageName,
      crew.map((c) => c.email),
    );
    const worker = crew[0]?.email ?? chief;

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
    const sendBackRemark = returned ? pick(SEND_BACK_REMARKS) : null;

    audit(ticketId, createdAt, ADMIN, createdEvent());
    let lastChange = createdAt;
    if (args.referral) {
      // Received from VMMS a little before; the Admin opened this ticket from it (spec 0029, AC-8)
      const receivedAt = subtractWorkHours(createdAt, between(0.5, 5));
      const wo = workOrderNumber(args.referral.spec, receivedAt);
      audit(ticketId, createdAt + 1, ADMIN, referralOpenedEvent(wo));
      lastChange = createdAt + 1;
      opened.set(args.referral.spec.n, {
        ticketId,
        repairNumber,
        receivedAt,
        createdAt,
        odometer: km,
        workOrderNumber: wo,
      });
    }

    // Logged at the wrong garage now and then, moved within the hour
    if (!args.open && chance(0.02) && garageNames.length > 1) {
      const from = pick(garageNames.filter((g) => g !== garageName));
      const at = createdAt + between(10, 50) * 60_000;
      if (plan.assignAt == null || at < plan.assignAt) {
        audit(ticketId, at, ADMIN, garageEvent(from, garageName));
        lastChange = at;
      }
    }

    // One mate on a showcase ticket was put on first and handed it to a demo login
    const giver = slot
      ? atGarage.find((c) => !c.demo && !crew.includes(c))
      : undefined;
    const taker =
      giver && (slot?.state === 'DUE_LATER' || slot?.state === 'LATE')
        ? crew.find((c) => c.email && !received.has(c.email))
        : giver && slot?.state === 'DUE_TODAY'
          ? crew.filter((c) => c.email && !received.has(c.email)).at(-1)
          : undefined;
    if (taker) received.add(taker.email!);

    // A demo login first put on a recent job it then leaves
    let leaverNeed: DemoNeed | undefined;
    let leaver: Crew | undefined;
    if (!slot && recent && plan.assignAt != null && crew.length) {
      for (const need of ['removed', 'handedOff'] as const) {
        const found = needing(garageName, need);
        const gap = (startAt ?? closedAt ?? 0) - plan.assignAt;
        if (found && !crew.includes(found) && gap > 20 * 60_000) {
          leaverNeed = need;
          leaver = found;
          break;
        }
      }
    }
    const extra = leaver ? [leaver.name] : [];

    // The garage's chief assigns the crew (move M1, one row as the API writes it)
    if (plan.assignAt != null && crew.length) {
      audit(
        ticketId,
        plan.assignAt,
        chief,
        mechanicsChangedEvent(
          'added',
          [...crew.map((c) => (c === taker ? giver!.name : c.name)), ...extra],
          { from: RepairStatus.OPEN, to: RepairStatus.ASSIGNED },
        ),
      );
      lastChange = plan.assignAt;
    }

    // An approved handoff, asked and answered before the work starts
    const handoff = (fromId: string, toId: string) => {
      const requestedAt = plan.assignAt! + 5 * 60_000;
      const decidedAt = plan.assignAt! + 12 * 60_000;
      handoffs.push({
        ticketId,
        fromId,
        toId,
        chiefEmail: chief,
        requestedAt,
        decidedAt,
      });
      return decidedAt;
    };
    const takenAt = taker ? handoff(giver!.id, taker.id) : null;
    if (takenAt) lastChange = Math.max(lastChange, takenAt);

    // Recent history only: a demo login taken off a job, or handing one off
    const room =
      !!plan.assignAt &&
      recent &&
      crew.length > 0 &&
      (startAt ?? closedAt ?? 0) - plan.assignAt > 20 * 60_000;
    if (room && leaver) {
      const at = plan.assignAt! + 15 * 60_000;
      if (leaverNeed === 'removed') {
        removeMechanic(ticketId, leaver, at, garageName);
      } else {
        handoff(leaver.id, crew[0].id);
      }
      needs.get(leaver.email!)!.delete(leaverNeed!);
      lastChange = Math.max(lastChange, at);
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

    // Holds (M7) with their note, each ended by M8 unless it is still on
    for (const hold of plan.holds) {
      // A showcase hold is the Admin's status override, so the crew hears of one
      audit(
        ticketId,
        hold.at,
        slot ? ADMIN : worker,
        slot
          ? statusOverrideEvent(
              RepairStatus.IN_PROGRESS,
              RepairStatus.ON_HOLD,
              hold.note,
            )
          : statusEvent(
              RepairStatus.IN_PROGRESS,
              RepairStatus.ON_HOLD,
              hold.note,
            ),
      );
      lastChange = hold.at;
      if (hold.until != null) {
        audit(
          ticketId,
          hold.until,
          worker,
          statusEvent(RepairStatus.ON_HOLD, RepairStatus.IN_PROGRESS),
        );
        lastChange = hold.until;
      }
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
      if (entry && pickable(createdAt) && (chance(0.94) || slot)) {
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
        linkAt! < fvDoneAt;
      const linkedBeforeVerification = linked && linkAt! < fvDoneAt;

      const rootCause = pick(problem.rootCauses);
      const report = pick(problem.reports);
      const hours = issueHours[index];

      if (linkedWhileOpen) {
        const total = entry!.steps.length;
        const followed = chance(0.9);
        const partly = Math.max(1, Math.floor(total * between(0.3, 0.7)));
        const doneCount =
          returned && isOpen
            ? total
            : slot && reachedProgress && !reachedVerification
              ? Math.min(partly, total - 1)
              : reachedVerification
                ? followed
                  ? total
                  : Math.max(0, total - int(1, 2))
                : reachedProgress && status !== RepairStatus.CANCELLED
                  ? Math.floor(total * between(0.2, 0.8))
                  : 0;
        const from = Math.max(startAt ?? createdAt, linkAt!);
        const to = reachedVerification ? fvDoneAt : workedUntil;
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
        plan.firstFvAt!,
        worker,
        statusEvent(RepairStatus.IN_PROGRESS, RepairStatus.FOR_VERIFICATION),
      );
      audit(
        ticketId,
        plan.returnAt!,
        chief,
        statusEvent(
          RepairStatus.FOR_VERIFICATION,
          RepairStatus.IN_PROGRESS,
          sendBackRemark,
        ),
      );
      lastChange = plan.returnAt!;
    }

    if (reachedVerification && slot?.crew.length === 1) {
      audit(
        ticketId,
        fvDoneAt,
        ADMIN,
        statusOverrideEvent(
          RepairStatus.IN_PROGRESS,
          RepairStatus.FOR_VERIFICATION,
          'The mechanic reported it done by phone; moved for checking',
        ),
      );
      lastChange = fvDoneAt;
    } else if (reachedVerification) {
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
      const costAt = plan.costAt!;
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
      isLumpSum = chance(0.05);
      partsCost = isLumpSum
        ? peso(
            lines.reduce((s, l) => s + l.subtotal, 0) * between(1.05, 1.2),
            50,
          )
        : lines.reduce((s, l) => s + l.subtotal, 0);
      laborCost = peso(totalHours * between(380, 460), 50);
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
            outsourcedCost: null,
            totalCost: null,
            isLumpSum: false,
          },
          {
            partsCost,
            laborCost,
            outsourcedCost: null,
            totalCost: ticketTotal(partsCost, laborCost, null),
            isLumpSum,
          },
        ),
      );
      lastChange = costAt;
    }

    // The garage's chief verifies and closes (M5)
    if (status === RepairStatus.CLOSED) {
      audit(
        ticketId,
        plan.completeAt!,
        chief,
        statusEvent(RepairStatus.FOR_VERIFICATION, RepairStatus.CLOSED),
      );
      lastChange = plan.completeAt!;
    }
    if (status === RepairStatus.CANCELLED) {
      audit(
        ticketId,
        plan.cancelAt!,
        ADMIN,
        statusEvent(
          plan.cancelFrom!,
          RepairStatus.CANCELLED,
          cancellationReason,
        ),
      );
      lastChange = plan.cancelAt!;
    }

    // A late invoice: unlocked, costs corrected, locked again by the save
    let unlockReason: string | null = null;
    const unlockAt = (plan.completeAt ?? Infinity) + between(1, 5) * DAY;
    if (
      status === RepairStatus.CLOSED &&
      partsCost != null &&
      laborCost != null &&
      unlockAt < today &&
      chance(0.03)
    ) {
      unlockReason = pick(UNLOCK_REASONS);
      const before = {
        partsCost,
        laborCost,
        outsourcedCost: null,
        totalCost: ticketTotal(partsCost, laborCost, null),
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
          outsourcedCost: null,
          totalCost: ticketTotal(partsCost, laborCost, null),
          isLumpSum,
        }),
      );
      lastChange = savedAt;
    }
    rows.parts.push(...ticketParts);

    // ── Edits after the assignment and before work starts: a raised priority, a date moved by
    // hand, or one of two mechanics taken off the job ──
    let finalPriority = priority;
    const due = dueResult(ticketId, priority, createdAt);
    let dueAt = due.dueAt;
    let dueAtSource: DueSource = due.source;
    let edited: Edit | null = null;
    const editFrom = plan.assignAt ?? createdAt;
    const editUntil = Math.min(startAt ?? Infinity, closedAt ?? Infinity, now);
    const editAt =
      editUntil - editFrom > HOUR
        ? editFrom + between(0.2, 0.8) * (editUntil - editFrom)
        : null;
    const editKind = editAt == null ? 1 : random();
    const made = new Set<Example>();
    const raise =
      editAt != null &&
      priority !== 'CRITICAL' &&
      (slot ? slot.state === 'IN_PROGRESS' : want('raise') || editKind < 0.05);
    if (raise) {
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
      made.add('raise');
    } else if (
      !slot &&
      editAt != null &&
      ((want('dueMove') && !want('raise')) ||
        (editKind >= 0.05 && editKind < 0.09))
    ) {
      const moved = moveDueByHand(ticketId, due.dueAt, editAt);
      dueAt = moved.dueAt;
      dueAtSource = moved.dueAtSource;
      edited = moved.edit;
      made.add('dueMove');
    }
    // The showcase's due dates are set by hand, so each list has its late, today and later job
    if (
      slot &&
      (slot.state === 'LATE' ||
        slot.state === 'DUE_TODAY' ||
        slot.state === 'DUE_LATER')
    ) {
      const clock = ctx.clock ?? now;
      const dayStart = clock - manilaHour(clock) * HOUR;
      const target =
        slot.state === 'LATE'
          ? Math.max(createdAt + HOUR, now - between(3, 20) * HOUR)
          : slot.state === 'DUE_TODAY'
            ? Math.min(
                Math.max(dayStart + 17 * HOUR, clock + 2 * HOUR),
                dayStart + DAY - 60_000,
              )
            : dayStart + int(2, 4) * DAY + 17 * HOUR;
      const at = Math.min(plan.assignAt! + 20 * 60_000, now);
      const moved = new Date(Math.round(target / 60_000) * 60_000);
      const drawn = pick(
        +moved < +dueAt ? DUE_EARLIER_REASONS : DUE_LATER_REASONS,
      );
      // The late job says what holds it up
      const reason = slot.state === 'LATE' ? LATE_REASON : drawn;
      audit(ticketId, at, ADMIN, dueDateEvent(dueAt, moved, reason));
      dueAt = moved;
      dueAtSource = 'MANUAL';
      edited = { at, email: ADMIN };
    }
    let assigned = crew;
    if (
      !slot &&
      editAt != null &&
      crew.length === 2 &&
      (want('removal') || chance(0.25))
    ) {
      const at = editAt + between(5, 30) * 60_000;
      if (at < editUntil) {
        const removal = removeMechanic(ticketId, crew[1], at, garageName);
        assigned = [crew[0]];
        if (working) crew[1].inProgress = false;
        if (!edited || at > edited.at) edited = removal;
        made.add('removal');
      }
    }
    if (edited) lastChange = Math.max(lastChange, edited.at);
    if (plan.holds.length) made.add('hold');
    if (returned) made.add('sentBack');
    if (status === RepairStatus.CANCELLED) made.add('cancel');
    // Only finished history settles an example (AC-9: a closed ticket had a hold)
    for (const e of made) {
      if (!args.open && (recent || ANY_TIME.includes(e))) owed.delete(e);
    }

    const chiefActor = seedActor(chief);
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
      reportedByUserId: VRMS_ADMIN.id,
      reportedByName: VRMS_ADMIN.name,
      // The garage's chief verified it when closing
      ...(status === RepairStatus.CLOSED && {
        verifiedByUserId: chiefActor.actorUserId,
        verifiedByName: chiefActor.actorName,
        verifiedAt: new Date(plan.completeAt!),
        // Spec 0029 (child 0005), AC-31: the road test after the fix adds a few km. Worked out
        // from the ticket id, not a draw, so the story's later draws stay as they were
        closingOdometer: km + 2 + (parseInt(ticketId.slice(-2), 16) % 14),
      }),
      partsCost,
      laborCost,
      // Spec 0038, AC-6 (shop jobs come with AC-8)
      totalCost: ticketTotal(partsCost, laborCost, null),
      isLumpSum,
      cancellationReason,
      remarks,
      unlockReason,
      sentBackAt: returned && isOpen ? new Date(plan.returnAt!) : null,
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
        assignedAt: new Date(c === taker ? takenAt! : plan.assignAt!),
        assignedByUserId: chiefActor.actorUserId,
        assignedByName: chiefActor.actorName,
      });
    }
    counts[status]++;
    if (slot) {
      showcase.push({
        ticketId,
        state: slot.state,
        mechanicIds: assigned.map((c) => c.id),
      });
    }

    return closedAt;
  }

  // One closed ticket from the last few days is unlocked right now, waiting for its fix
  const recent = shuffle(
    rows.tickets.filter(
      (t) =>
        t.repairStatus === RepairStatus.CLOSED &&
        today - +t.closedAt! < 5 * DAY,
    ),
  )[0];
  if (recent) {
    const at = Math.min(now - HOUR, +recent.closedAt! + between(2, 20) * HOUR);
    recent.isUnlocked = true;
    recent.unlockReason = UNLOCK_REASONS[0];
    recent.updatedAt = new Date(at);
    audit(recent.id!, at, ADMIN, unlockEvent(UNLOCK_REASONS[0]));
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
      `${counts.OPEN} open, ${counts.ASSIGNED} assigned, ${counts.IN_PROGRESS} in progress, ` +
      `${counts.ON_HOLD} on hold, ${counts.FOR_VERIFICATION} for verification`,
  );
  console.log(
    `  ${rows.issues.length} issues (${linked} linked to a known fix), ${rows.steps.length} checklist steps, ` +
      `${rows.parts.length} parts lines, ${rows.audits.length} audit rows, ${suggestions.length} open suggestions\n`,
  );
  return { opened, showcase, handoffs };
}
