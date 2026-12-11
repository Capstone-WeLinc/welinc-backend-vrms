import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import { Prisma, PrismaClient } from '@prisma/client';
import type { FleetTruck } from '../../prisma/seeds/fleet';
import { seedKnowledge } from '../../prisma/seeds/knowledge.seed';
import { setStoryNow } from '../../prisma/seeds/random';
import { seedRepairs, RepairStory } from '../../prisma/seeds/repairs.seed';
import { MANIFEST_PEOPLE, vrmsRole } from '../../prisma/seeds/shared-ids';
import {
  CHIEF_CREW,
  DEMO_MECHANICS,
  showcaseSlots,
} from '../../prisma/seeds/showcase';
import {
  DueTicket,
  hasDueChange,
  planDueDates,
} from '../../prisma/seeds/due-results.seed';
import { planTimeLog, StoryTicket } from '../../prisma/seeds/time-log.seed';

// Spec 0032, the demo showcase: the repair story on a 36 truck fleet, run against a stand in
// database that only keeps what is written.

type Row = Record<string, unknown>;

function standIn(read: Record<string, Row[]>) {
  const written: Record<string, Row[]> = {};
  const model = (name: string) => {
    const keep = (data: Row | Row[]) => {
      const rows = Array.isArray(data) ? data : [data];
      (written[name] ??= []).push(...rows);
    };
    return new Proxy(
      {},
      {
        get: (_, method: string) => (args?: { data?: Row | Row[] }) => {
          if (args?.data) keep(args.data);
          if (method === 'findMany') {
            return Promise.resolve(read[name] ?? written[name] ?? []);
          }
          return Promise.resolve({ id: `${name}-${written[name]?.length}` });
        },
      },
    );
  };
  const prisma = new Proxy(
    {},
    { get: (_, name: string) => (name === 'then' ? undefined : model(name)) },
  );
  return { prisma: prisma as unknown as PrismaClient, written };
}

const GARAGES = { Marikina: 16, Pulilan: 8, 'Sta. Rosa': 12 };
// A Friday mid morning in Manila, inside shop hours
const NOW = Date.parse('2026-12-04T02:30:00Z');

describe('demo showcase', () => {
  let story: RepairStory;
  let written: Record<string, Row[]>;
  const mechanics = MANIFEST_PEOPLE.filter(
    (p) =>
      vrmsRole(p) === 'MECHANIC' && p.state === 'active' && p.group !== 'state',
  ).map((p) => ({
    id: `mech-${p.id}`,
    authUserId: p.id,
    email: p.email,
    name: p.name,
    isActive: true,
  }));
  const idOf = (email: string) => mechanics.find((m) => m.email === email)!.id;

  const ticket = (id: string) => written.repairTicket.find((t) => t.id === id)!;
  const stepsOf = (ticketId: string) => {
    const issues = written.repairIssue
      .filter((i) => i.repairTicketId === ticketId)
      .map((i) => i.id);
    return written.repairIssueStep.filter((s) =>
      issues.includes(s.repairIssueId),
    );
  };

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    setStoryNow(NOW);
    const garages = Object.keys(GARAGES).map((name) => ({ id: name, name }));
    const db = standIn({
      garage: garages,
      mechanic: [
        ...mechanics,
        {
          id: 'mech-chief',
          authUserId: 'chief',
          email: CHIEF_CREW,
          name: 'Sta. Rosa Chief',
          isActive: true,
        },
      ],
      issueCategory: [
        'Brakes',
        'Cooling',
        'Electrical',
        'Engine',
        'General',
        'Suspension',
        'Transmission',
      ].map((name) => ({ id: name, name, fixHours: new Prisma.Decimal(4) })),
      knowledgeEntry: [],
    });
    const { entries, categoryId } = await seedKnowledge(db.prisma, NOW);
    const vehicles = Object.entries(GARAGES).flatMap(([garage, count]) =>
      Array.from(
        { length: count },
        (_, i) =>
          ({
            garage,
            size: i % 3 ? 'big' : 'small',
            kmPerDay: 150,
            vehicle: {
              id: `${garage}-${i}`,
              plateNumber: `${garage}-${i}`,
              odometer: 80_000 + i * 9_000,
              truckSizeCategory: 'Medium Duty',
            },
          }) as unknown as FleetTruck,
      ),
    );
    story = await seedRepairs(db.prisma, {
      now: NOW,
      vehicles,
      drivers: [],
      entries,
      categoryId,
      referrals: [],
    });
    written = db.written;
  });

  it('logs time behind the story that keeps the clock rules (spec 0039, AC-33)', () => {
    const of = (table: string, ticketId: unknown) =>
      (written[table] ?? []).filter((r) => r.repairTicketId === ticketId);
    const tickets = written.repairTicket.map((t) => ({
      ...t,
      assignments: of('ticketAssignment', t.id).map((a) => ({
        ...a,
        mechanic: {
          name: 'Mechanic',
          authUserId: mechanics.find((m) => m.id === a.mechanicId)?.authUserId,
        },
      })),
      issues: of('repairIssue', t.id),
      auditLogs: of('auditLog', t.id),
    })) as unknown as StoryTicket[];
    const { entries, logged } = planTimeLog(tickets, {
      now: NOW,
      clock: NOW,
      demoUserIds: new Set(
        mechanics
          .filter((m) => DEMO_MECHANICS.includes(m.email))
          .map((m) => m.authUserId),
      ),
    });

    const live = entries.filter((e) => !e.removedAt);
    for (const e of live) {
      if (e.endedAt) {
        expect(+e.endedAt).toBeGreaterThan(+e.startedAt);
        expect(+e.endedAt).toBeLessThanOrEqual(+e.capAt);
      }
    }
    const byPerson = new Map<string, typeof live>();
    for (const e of live) {
      byPerson.set(e.mechanicId, [...(byPerson.get(e.mechanicId) ?? []), e]);
    }
    for (const list of byPerson.values()) {
      list.sort((a, b) => +a.startedAt - +b.startedAt);
      // Never overlapping, so at most the last one runs
      list.slice(1).forEach((e, i) => {
        expect(list[i].endedAt).not.toBeNull();
        expect(+e.startedAt).toBeGreaterThanOrEqual(+list[i].endedAt!);
      });
    }
    expect(live.filter((e) => !e.endedAt).length).toBeGreaterThan(2);
    expect(entries.filter((e) => e.removedAt)).toHaveLength(1);

    // Spec 0048 (task 10b): at least one garage has >= 2 mechanics with running clocks alongside
    // idle mechanics in the same garage
    const runningIds = new Set(
      live.filter((e) => !e.endedAt).map((e) => e.mechanicId),
    );
    const garageOfTicket = new Map(
      written.repairTicket.map((t) => [t.id, t.garageId as string]),
    );
    const garageRunning = new Map<string, Set<string>>();
    for (const e of live.filter((x) => !x.endedAt)) {
      const g = garageOfTicket.get(e.repairTicketId);
      if (!g) continue;
      if (!garageRunning.has(g)) garageRunning.set(g, new Set());
      garageRunning.get(g)!.add(e.mechanicId);
    }
    const garageCrew = new Map<string, Set<string>>();
    for (const a of written.ticketAssignment) {
      const g = garageOfTicket.get(a.repairTicketId);
      if (!g) continue;
      if (!garageCrew.has(g)) garageCrew.set(g, new Set());
      garageCrew.get(g)!.add(a.mechanicId as string);
    }
    const hasMixedGarage = [...garageRunning.entries()].some(
      ([g, runningSet]) => {
        const totalInGarage = garageCrew.get(g)?.size ?? 0;
        return runningSet.size >= 2 && totalInGarage > runningSet.size;
      },
    );
    expect(hasMixedGarage).toBe(true);
    expect(runningIds.size).toBeGreaterThanOrEqual(2);

    // Most typed hours stay backed by the log, so usual times keep their samples
    const typed = written.repairIssue.filter(
      (i) => i.hoursSpent != null && logged.has(i.id as string),
    );
    const backed = typed.filter((i) => {
      const log = logged.get(i.id as string)!;
      return Math.abs(Number(i.hoursSpent) - log) <= 0.25 * log;
    });
    expect(typed.length).toBeGreaterThan(50);
    const all = written.repairIssue.filter((i) => i.hoursSpent != null);
    process.stdout.write(
      `time log seed: ${entries.length} entries, typed issues ${all.length}, with logged ${typed.length}, backed ${backed.length}\n`,
    );
    expect(backed.length / typed.length).toBeGreaterThan(0.7);
  });

  it('closes about 4 of 5 on time each month and leaves only the held up jobs overdue', () => {
    const tickets = written.repairTicket.map((t) => ({
      ...t,
      dueMoved: hasDueChange({
        auditLogs: written.auditLog.filter(
          (a) => a.repairTicketId === t.id,
        ) as { changes: unknown }[],
      }),
    })) as unknown as DueTicket[];
    const late = story.showcase.filter((s) => s.state === 'LATE');
    const { moves } = planDueDates(tickets, {
      now: NOW,
      lateIds: new Set(late.map((s) => s.ticketId)),
    });
    const due = (t: DueTicket) => +(moves.get(t.id) ?? t.dueAt!);

    const months = new Map<string, boolean[]>();
    for (const t of tickets) {
      if (t.repairStatus !== 'CLOSED' || !t.dueAt) continue;
      const month = new Date(+t.closedAt! + 8 * 3_600_000)
        .toISOString()
        .slice(0, 7);
      months.set(month, [...(months.get(month) ?? []), +t.closedAt! <= due(t)]);
    }
    const shares = [...months.entries()].sort().map(([month, list]) => ({
      month,
      n: list.length,
      share: list.filter(Boolean).length / list.length,
    }));
    // The month just begun has too few closes for a ceiling, but never reads badly
    for (const { n, share } of shares) {
      expect(share).toBeGreaterThanOrEqual(0.7);
      if (n >= 8) expect(share).toBeLessThanOrEqual(0.9);
    }
    // Not the same figure every month
    expect(
      new Set(shares.map((s) => Math.round(s.share * 100))).size,
    ).toBeGreaterThan(3);

    const overdue = tickets.filter(
      (t) =>
        t.repairStatus !== 'CLOSED' &&
        t.repairStatus !== 'CANCELLED' &&
        t.dueAt &&
        due(t) < NOW,
    );
    // The shop story adds the fourth (outsourcing seed)
    expect(overdue.map((t) => t.id).sort()).toEqual(
      late.map((s) => s.ticketId).sort(),
    );
  });

  it('keeps some trucks free in every garage, also on a small fleet', () => {
    expect(showcaseSlots('Pulilan', 8)).toHaveLength(4);
    expect(showcaseSlots('Sta. Rosa', 12)).toHaveLength(4);
    expect(showcaseSlots('Marikina', 12)).toHaveLength(3);
    expect(showcaseSlots('Sta. Rosa', 2)).toHaveLength(1);
    // About a third of 36 trucks: 4 + 4 + 3 here, plus the spare Open truck and the shop job
    expect(story.showcase).toHaveLength(11);
  });

  it.each(DEMO_MECHANICS)('gives %s live work and a done history', (email) => {
    const mine = story.showcase.filter((s) =>
      s.mechanicIds.includes(idOf(email)),
    );
    expect(
      mine.some((s) => s.state === 'IN_PROGRESS' || s.state === 'LATE'),
    ).toBe(true);
    const done = written.ticketAssignment.filter(
      (a) =>
        a.mechanicId === idOf(email) &&
        ticket(a.repairTicketId as string).repairStatus === 'CLOSED',
    );
    expect(done.length).toBeGreaterThan(5);
  });

  it('gives every showcase ticket a checklist that fits its state', () => {
    for (const s of story.showcase) {
      const steps = stepsOf(s.ticketId);
      const ticked = steps.filter((x) => x.checkedAt).length;
      expect(steps.length).toBeGreaterThan(1);
      if (s.state === 'IN_PROGRESS' || s.state === 'ON_HOLD') {
        expect(ticked).toBeGreaterThan(0);
        expect(ticked).toBeLessThan(steps.length);
      }
      if (s.state === 'LATE') {
        expect(ticked).toBe(0);
      }
    }
  });

  it('dates the late, today and later jobs, and marks the sent back ones', () => {
    const day = (t: number) => Math.floor((t + 8 * 3_600_000) / 86_400_000);
    for (const s of story.showcase) {
      const t = ticket(s.ticketId);
      const due = +(t.dueAt as Date);
      if (s.state === 'LATE') expect(due).toBeLessThan(NOW);
      if (s.due === 'TODAY') {
        expect(s.state).toBe('IN_PROGRESS');
        expect(due).toBeGreaterThan(NOW);
        expect(day(due)).toBe(day(NOW));
      }
      if (s.due === 'LATER') expect(day(due)).toBeGreaterThan(day(NOW));
      expect(!!t.sentBackAt).toBe(s.state === 'SENT_BACK');
    }
  });

  it('hands each demo login a job and verifies one of theirs lately', () => {
    for (const email of DEMO_MECHANICS) {
      const id = idOf(email);
      expect(story.handoffs.some((h) => h.toId === id)).toBe(true);
      expect(
        written.ticketAssignment.some((a) => {
          const t = ticket(a.repairTicketId as string);
          return (
            a.mechanicId === id &&
            t.repairStatus === 'CLOSED' &&
            NOW - +(t.closedAt as Date) < 40 * 86_400_000
          );
        }),
      ).toBe(true);
    }
  });

  it('keeps one open ticket a truck', () => {
    const open = written.repairTicket.filter(
      (t) => !['CLOSED', 'CANCELLED'].includes(t.repairStatus as string),
    );
    // 11 showcase tickets and the spare Open one (garage moves and the shop job come later)
    expect(open).toHaveLength(12);
    expect(new Set(open.map((t) => t.vehicleId)).size).toBe(12);
  });

  it('hands each demo login work to and from it, and cancels one of theirs', () => {
    for (const email of DEMO_MECHANICS) {
      const id = idOf(email);
      expect(story.handoffs.some((h) => h.toId === id)).toBe(true);
      expect(story.handoffs.some((h) => h.fromId === id)).toBe(true);
      expect(
        written.auditLog.some(
          (a) =>
            a.action === 'MECHANIC_UNASSIGNED' &&
            JSON.stringify(a.changes).includes(
              mechanics.find((m) => m.id === id)!.name,
            ),
        ),
      ).toBe(true);
      expect(
        written.ticketAssignment.some(
          (a) =>
            a.mechanicId === id &&
            ticket(a.repairTicketId as string).repairStatus === 'CANCELLED',
        ),
      ).toBe(true);
    }
  });

  it('gives the garage chief one open and one closed job of their own, never verified by one of the crew', () => {
    const mine = written.ticketAssignment
      .filter((a) => a.mechanicId === 'mech-chief')
      .map((a) => ticket(a.repairTicketId as string));
    expect(mine.filter((t) => t.repairStatus === 'IN_PROGRESS')).toHaveLength(
      1,
    );
    expect(mine.filter((t) => t.repairStatus === 'CLOSED')).toHaveLength(1);
    expect(mine).toHaveLength(2);
    for (const t of written.repairTicket.filter(
      (x) => x.repairStatus === 'CLOSED',
    )) {
      const crew = written.ticketAssignment
        .filter((a) => a.repairTicketId === t.id)
        .map((a) => a.mechanicId);
      const verifier = t.verifiedByUserId;
      const verifierRow = [
        ...mechanics,
        { id: 'mech-chief', authUserId: 'chief' },
      ]
        .filter((m) => crew.includes(m.id))
        .map((m) => m.authUserId);
      expect(verifierRow).not.toContain(verifier);
    }
  });
});
