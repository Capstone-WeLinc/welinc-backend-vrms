import { createHash } from 'node:crypto';
import {
  DueAtSource,
  HoldDecision,
  HoldEndCause,
  Prisma,
  PrismaClient,
  RepairStatus,
} from '@prisma/client';
import {
  holdConfirmedEvent,
  holdEndedEvent,
  holdRejectedEvent,
  holdStartedEvent,
} from '../../src/modules/vrms/audit-events';
import {
  HOLD_CODES,
  heldDueAt,
  workLeftMinutes,
} from '../../src/modules/vrms/holds/hold-rules';
import { HOLD_REASON_LIST } from '../../src/modules/vrms/lookups/lookup-lists';
import { DAY, HOUR } from './random';
import { chiefOf, seedActor, VRMS_ADMIN } from './shared-ids';

// Spec 0049, AC-27: a hold row for every hold the story already tells. Each move into On hold in
// the audit trail (the repairs, garage move and showcase seeds) becomes one hold; the next move
// out of On hold ends it. Nothing new is invented on the timeline, so the history, the status and
// the time log still agree.
//
// Counts: the story holds about 6 to 10 tickets On hold now and about 20 to 40 closed tickets
// that were held once, across the garages; that is every hold there is, so the report and the
// breakdown show a working month. The states are dealt out by rule, never by a random draw (this
// runs after every other module and moves no draw):
// - open holds, newest first: the newest is waiting for confirmation (placed hours ago, under
//   the 24 hours of tickets.hold_confirm_hours); the next one placed over 24 hours ago is waiting
//   too (overdue to confirm); a ticket the story made late (the showcase's late ones) is a parts
//   hold past its expected date; the rest are confirmed and on time;
// - ended holds, latest end first: one resumed before anyone decided (still "Hold to confirm"),
//   one rejected, one whose parts wait to be added and one whose parts were added (on a ticket
//   that has part lines); the rest were confirmed, then resumed or ended by the move out;
// - the reason comes from the hold's note (parts, approval, tool, else Other with the note).

const MIN = 60_000;

export type HoldEpisode = {
  ticketId: string;
  garage: string;
  start: { at: Date; email: string | null; role: string | null };
  note: string | null;
  /** The move out of On hold; null while the ticket is still held */
  end: {
    at: Date;
    email: string | null;
    to: RepairStatus;
    override: boolean;
  } | null;
  /** The ticket's due date and source when the hold started (open holds: today's) */
  dueAt: Date | null;
  dueAtSource: DueAtSource | null;
  /** The ticket's own part lines, for a hold whose parts were added */
  parts: { id: string; name: string; quantity: number }[];
};

export type HoldPart = {
  name: string;
  quantity: number;
  supplier: string | null;
  repairPartId: string | null;
  addedAt: Date | null;
};

export type HoldPlan = {
  episode: HoldEpisode;
  code: keyof typeof HOLD_CODES;
  decision: HoldDecision;
  decidedAt: Date | null;
  decidedByEmail: string | null;
  decisionReason: string | null;
  expectedAt: Date;
  endCause: HoldEndCause | null;
  parts: HoldPart[];
  /** Open holds only: the paused due date (AC-11) */
  heldDue: Date | null;
  workLeft: number;
};

/** A part a note names; the first match wins. */
const NOTE_PARTS: [RegExp, Omit<HoldPart, 'repairPartId' | 'addedAt'>][] = [
  [
    /brake chamber/i,
    { name: 'Brake chamber', quantity: 1, supplier: 'Banawe Truck Parts' },
  ],
  [
    /clutch kit/i,
    { name: 'Clutch kit', quantity: 1, supplier: 'Manila Diesel Supply' },
  ],
  [
    /alternator/i,
    { name: 'Alternator (rewound)', quantity: 1, supplier: 'Rewinding shop' },
  ],
  [
    /seal kit/i,
    { name: 'Fuel feed pump seal kit', quantity: 1, supplier: null },
  ],
  [/injector/i, { name: 'Fuel injector', quantity: 1, supplier: null }],
  [/tyre|tire/i, { name: 'Tyre 11R22.5', quantity: 2, supplier: null }],
];
const DEFAULT_PARTS: Omit<HoldPart, 'repairPartId' | 'addedAt'>[] = [
  { name: 'Brake pads (set)', quantity: 2, supplier: 'Banawe Truck Parts' },
  { name: 'Oil filter', quantity: 1, supplier: null },
  { name: 'Wheel bearing', quantity: 2, supplier: 'Manila Diesel Supply' },
];

export function reasonOf(note: string | null): keyof typeof HOLD_CODES {
  if (!note) return 'parts';
  if (/approval/i.test(note)) return 'approval';
  if (/\btool\b|rig\b|equipment/i.test(note)) return 'tool';
  if (/part|ordered|stock|seal|kit|rewind/i.test(note)) return 'parts';
  return 'other';
}

function partsFor(note: string | null, index: number): HoldPart[] {
  const named = NOTE_PARTS.find(([re]) => note && re.test(note))?.[1];
  const part = named ?? DEFAULT_PARTS[index % DEFAULT_PARTS.length];
  return [{ ...part, repairPartId: null, addedAt: null }];
}

const approver = (e: HoldEpisode) =>
  e.start.role === 'ADMIN' || e.start.role === 'CHIEF_MECHANIC';
const minDate = (...ds: Date[]) => new Date(Math.min(...ds.map(Number)));

/** Spec 0049, AC-27: deals the hold states out over the story's holds. Pure, no draws. */
export function planHolds(episodes: HoldEpisode[], now: Date): HoldPlan[] {
  const byStart = (a: HoldEpisode, b: HoldEpisode) =>
    +b.start.at - +a.start.at || a.ticketId.localeCompare(b.ticketId);
  const open = episodes.filter((e) => !e.end).sort(byStart);
  const ended = episodes
    .filter((e) => e.end)
    .sort(
      (a, b) => +b.end!.at - +a.end!.at || a.ticketId.localeCompare(b.ticketId),
    );

  // A Chief or Admin places a hold already confirmed, so the waiting ones are a mechanic's
  const pendingNew = open.find((e) => !approver(e));
  const pendingOld = open.find(
    (e) => e !== pendingNew && !approver(e) && +now - +e.start.at > DAY,
  );
  const rejectedNow = new Set<HoldEpisode>();
  const plans: HoldPlan[] = [];

  open.forEach((e, i) => {
    const pending = e === pendingNew || e === pendingOld;
    // The story made this ticket late before the hold: its parts are late too
    const late = !pending && !!e.dueAt && +e.dueAt < +now;
    const code = late ? 'parts' : reasonOf(e.note);
    const expectedAt = late
      ? new Date(+e.start.at + Math.max(HOUR, (+now - +e.start.at) / 2))
      : new Date(+now + (1 + (i % 3)) * DAY);
    const workLeft = workLeftMinutes(e.dueAt, e.start.at);
    const self = approver(e);
    plans.push({
      episode: e,
      code,
      decision: pending && !self ? 'PENDING' : 'CONFIRMED',
      decidedAt:
        pending && !self
          ? null
          : self
            ? e.start.at
            : minDate(new Date(+e.start.at + 40 * MIN), now),
      decidedByEmail:
        pending && !self ? null : self ? e.start.email : chiefOf(e.garage),
      decisionReason: null,
      expectedAt,
      endCause: null,
      parts: code === 'parts' ? partsFor(e.note, i) : [],
      heldDue: heldDueAt({
        expectedAt,
        workLeftMinutes: workLeft,
        dueAtBefore: e.dueAt,
      }),
      workLeft,
    });
  });

  // The four ended states go to the latest holds that can carry them
  const resumable = ended.filter(
    (e) => e.end!.to === 'IN_PROGRESS' && !e.end!.override,
  );
  const undecided = resumable.find((e) => !approver(e));
  const rejected = resumable.find((e) => e !== undecided && !approver(e));
  const free = (e: HoldEpisode) => e !== undecided && e !== rejected;
  const partsNote = (e: HoldEpisode) => reasonOf(e.note) === 'parts';
  const withParts =
    resumable.find((e) => free(e) && e.parts.length > 0 && partsNote(e)) ??
    resumable.find((e) => free(e) && e.parts.length > 0);
  const waiting =
    resumable.find((e) => free(e) && e !== withParts && partsNote(e)) ??
    resumable.find((e) => free(e) && e !== withParts);
  if (rejected) rejectedNow.add(rejected);

  ended.forEach((e, i) => {
    const end = e.end!;
    const isParts = e === withParts || e === waiting;
    const code = isParts ? 'parts' : reasonOf(e.note);
    const self = approver(e);
    // The expected date the mechanic gave: a day or two out, kept inside the 60 day cap
    const expectedAt = new Date(+e.start.at + (1 + (i % 2)) * DAY);
    let parts = code === 'parts' ? partsFor(e.note, i) : [];
    if (e === withParts) {
      const line = e.parts[0];
      parts = [
        {
          name: line.name.slice(0, 100),
          quantity: line.quantity,
          supplier: null,
          repairPartId: line.id,
          addedAt: new Date(+end.at + 20 * MIN),
        },
      ];
    }
    const cause: HoldEndCause = rejectedNow.has(e)
      ? 'REJECTED'
      : end.override
        ? 'OVERRIDE'
        : end.to === 'OUTSOURCED'
          ? 'OUTSOURCED'
          : end.to === 'CANCELLED'
            ? 'CANCELLED'
            : end.to === 'IN_PROGRESS'
              ? 'RESUMED'
              : 'OVERRIDE';
    const decidedAt =
      e === undecided
        ? null
        : rejectedNow.has(e)
          ? end.at
          : self
            ? e.start.at
            : minDate(new Date(+e.start.at + 40 * MIN), end.at);
    plans.push({
      episode: e,
      code,
      decision:
        e === undecided
          ? 'PENDING'
          : rejectedNow.has(e)
            ? 'REJECTED'
            : 'CONFIRMED',
      decidedAt,
      decidedByEmail: decidedAt
        ? self
          ? e.start.email
          : chiefOf(e.garage)
        : null,
      decisionReason: rejectedNow.has(e)
        ? 'The part is in stock at the other garage; carry on with the repair.'
        : null,
      expectedAt,
      endCause: cause,
      parts,
      heldDue: null,
      workLeft: workLeftMinutes(e.dueAt, e.start.at),
    });
  });
  return plans;
}

/** The same id on every run of the same story, with no draw. */
function stableId(...parts: string[]) {
  const hex = createHash('sha1').update(parts.join('|')).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type Change = { field?: string; before?: unknown; after?: unknown };

/** `ticketIds` limits it to those tickets (the db test shares its database with others). */
export async function seedHolds(
  prisma: PrismaClient,
  nowMs: number,
  ticketIds?: string[],
) {
  const now = new Date(nowMs);
  const reasons = await prisma.lookupValue.findMany({
    where: { list: HOLD_REASON_LIST, code: { not: null } },
    select: { id: true, code: true, name: true },
  });
  const reasonBy = new Map(reasons.map((r) => [r.code!, r]));
  if (reasonBy.size < 4) {
    console.warn(
      'Hold reasons missing (migration not applied?); no holds seeded.',
    );
    return;
  }

  const rows = await prisma.auditLog.findMany({
    where: {
      action: { in: ['STATUS_CHANGE', 'STATUS_OVERRIDE'] },
      repairTicketId: ticketIds ? { in: ticketIds } : { not: null },
    },
    orderBy: [{ repairTicketId: 'asc' }, { createdAt: 'asc' }],
    select: {
      repairTicketId: true,
      action: true,
      changes: true,
      note: true,
      createdAt: true,
      actorEmail: true,
      actorRole: true,
    },
  });
  const moves = rows
    .map((r) => {
      const c = (r.changes as Change[])[0] ?? {};
      return c.field === 'repairStatus'
        ? { ...r, before: String(c.before), after: String(c.after) }
        : null;
    })
    .filter((m): m is NonNullable<typeof m> => !!m)
    .filter((m) => m.before === 'ON_HOLD' || m.after === 'ON_HOLD');
  if (!moves.length) return;

  const tickets = await prisma.repairTicket.findMany({
    where: { id: { in: [...new Set(moves.map((m) => m.repairTicketId!))] } },
    select: {
      id: true,
      repairStatus: true,
      dueAt: true,
      dueAtSource: true,
      garage: { select: { name: true } },
      repairParts: {
        orderBy: { createdAt: 'asc' },
        select: { id: true, description: true, quantity: true },
      },
    },
  });
  const ticketBy = new Map(tickets.map((t) => [t.id, t]));

  const episodes: HoldEpisode[] = [];
  let current: HoldEpisode | null = null;
  for (const m of moves) {
    const t = ticketBy.get(m.repairTicketId!)!;
    if (m.after === 'ON_HOLD') {
      current = {
        ticketId: t.id,
        garage: t.garage.name,
        start: { at: m.createdAt, email: m.actorEmail, role: m.actorRole },
        note: m.note,
        end: null,
        dueAt: t.dueAt,
        dueAtSource: t.dueAtSource,
        parts: t.repairParts.map((p) => ({
          id: p.id,
          name: p.description,
          quantity: p.quantity,
        })),
      };
      episodes.push(current);
    } else if (current && current.ticketId === t.id) {
      current.end = {
        at: m.createdAt,
        email: m.actorEmail,
        to: m.after as RepairStatus,
        override: m.action === 'STATUS_OVERRIDE',
      };
      current = null;
    }
  }
  // A closed ticket's past hold ended on its move out; only an On hold ticket keeps one open
  const live = episodes.filter(
    (e) => e.end || ticketBy.get(e.ticketId)!.repairStatus === 'ON_HOLD',
  );

  const plans = planHolds(live, now);
  const audits: Prisma.AuditLogCreateManyInput[] = [];
  const holds: Prisma.TicketHoldCreateManyInput[] = [];
  const parts: Prisma.TicketHoldPartCreateManyInput[] = [];
  const nameOf = (email: string | null) =>
    email ? seedActor(email).actorName : 'System';

  for (const p of plans) {
    const e = p.episode;
    const reason = reasonBy.get(p.code)!;
    const id = stableId(e.ticketId, e.start.at.toISOString());
    const requester = e.start.email ?? VRMS_ADMIN.email;
    const startedDecision =
      p.decision === 'CONFIRMED' && p.decidedAt === e.start.at
        ? 'CONFIRMED'
        : 'PENDING';
    holds.push({
      id,
      repairTicketId: e.ticketId,
      reasonId: reason.id,
      reasonName: reason.name,
      note: e.note,
      expectedAt: p.expectedAt,
      decision: p.decision,
      requestedByUserId: seedActor(requester).actorUserId ?? VRMS_ADMIN.id,
      requestedByName: nameOf(requester),
      decidedByUserId: p.decidedByEmail
        ? seedActor(p.decidedByEmail).actorUserId
        : null,
      decidedByName: p.decidedByEmail ? nameOf(p.decidedByEmail) : null,
      decidedAt: p.decidedAt,
      decisionReason: p.decisionReason,
      startedAt: e.start.at,
      endedAt: e.end?.at ?? null,
      endCause: p.endCause,
      endedByUserId: e.end?.email ? seedActor(e.end.email).actorUserId : null,
      endedByName: e.end ? nameOf(e.end.email) : null,
      dueAtBefore: e.dueAt,
      dueSourceBefore: e.dueAtSource,
      workLeftMinutes: p.workLeft,
      createdAt: e.start.at,
    });
    p.parts.forEach((part, i) =>
      parts.push({ id: stableId(id, String(i)), holdId: id, ...part }),
    );

    const actor = seedActor(requester);
    audits.push({
      repairTicketId: e.ticketId,
      ...actor,
      ...holdStartedEvent({
        reasonName: reason.name,
        expectedAt: p.expectedAt,
        parts: p.parts,
        decision: startedDecision,
        note: e.note,
      }),
      createdAt: new Date(+e.start.at + 1),
    });
    if (
      p.decision === 'CONFIRMED' &&
      startedDecision === 'PENDING' &&
      p.decidedByEmail
    ) {
      audits.push({
        repairTicketId: e.ticketId,
        ...seedActor(p.decidedByEmail),
        ...holdConfirmedEvent(nameOf(requester)),
        createdAt: p.decidedAt!,
      });
    }
    if (e.end) {
      const endActor = seedActor(
        p.decision === 'REJECTED' && p.decidedByEmail
          ? p.decidedByEmail
          : (e.end.email ?? VRMS_ADMIN.email),
      );
      audits.push({
        repairTicketId: e.ticketId,
        ...endActor,
        ...(p.endCause === 'REJECTED'
          ? holdRejectedEvent(nameOf(requester), p.decisionReason!, true)
          : holdEndedEvent(
              p.endCause as 'RESUMED' | 'OUTSOURCED' | 'CANCELLED' | 'OVERRIDE',
            )),
        createdAt: new Date(+e.end.at + 1),
      });
    }
  }

  await prisma.ticketHold.createMany({ data: holds });
  if (parts.length) await prisma.ticketHoldPart.createMany({ data: parts });
  await prisma.auditLog.createMany({ data: audits });
  // AC-11: an open hold pauses the due clock: expected date plus the work that was left
  for (const p of plans.filter((x) => !x.episode.end)) {
    await prisma.repairTicket.update({
      where: { id: p.episode.ticketId },
      data: {
        dueAt: p.heldDue,
        dueAtSource: p.heldDue ? DueAtSource.HOLD : p.episode.dueAtSource,
      },
    });
  }

  const count = (f: (p: HoldPlan) => boolean) => plans.filter(f).length;
  console.log(
    `Seeded ${plans.length} holds: ${count((p) => !p.episode.end)} open ` +
      `(${count((p) => !p.episode.end && p.decision === 'PENDING')} to confirm, ` +
      `${count((p) => !p.episode.end && +p.expectedAt < nowMs)} past their date), ` +
      `${count((p) => p.decision === 'REJECTED')} rejected, ` +
      `${count((p) => !!p.episode.end && p.decision === 'PENDING')} resumed undecided.`,
  );
}
