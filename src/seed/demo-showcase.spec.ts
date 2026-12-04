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

  it('keeps some trucks free in every garage, also on a small fleet', () => {
    expect(showcaseSlots('Pulilan', 8)).toHaveLength(6);
    expect(showcaseSlots('Sta. Rosa', 12)).toHaveLength(8);
    expect(showcaseSlots('Sta. Rosa', 2)).toHaveLength(1);
    expect(story.showcase).toHaveLength(21);
  });

  it.each(DEMO_MECHANICS)(
    'gives %s every state and a done history',
    (email) => {
      const mine = story.showcase.filter((s) =>
        s.mechanicIds.includes(idOf(email)),
      );
      const states = new Set(mine.map((s) => s.state));
      for (const state of [
        'IN_PROGRESS',
        'SENT_BACK',
        'FOR_VERIFICATION',
        'DUE_TODAY',
        'LATE',
        'ON_HOLD',
      ]) {
        expect(states).toContain(state);
      }
      const done = written.ticketAssignment.filter(
        (a) =>
          a.mechanicId === idOf(email) &&
          ticket(a.repairTicketId as string).repairStatus === 'CLOSED',
      );
      expect(done.length).toBeGreaterThan(5);
    },
  );

  it('gives every showcase ticket a checklist that fits its state', () => {
    for (const s of story.showcase) {
      const steps = stepsOf(s.ticketId);
      const ticked = steps.filter((x) => x.checkedAt).length;
      expect(steps.length).toBeGreaterThan(1);
      if (s.state === 'IN_PROGRESS' || s.state === 'ON_HOLD') {
        expect(ticked).toBeGreaterThan(0);
        expect(ticked).toBeLessThan(steps.length);
      }
      if (['DUE_TODAY', 'LATE', 'DUE_LATER'].includes(s.state)) {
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
      if (s.state === 'DUE_TODAY') {
        expect(due).toBeGreaterThan(NOW);
        expect(day(due)).toBe(day(NOW));
      }
      if (s.state === 'DUE_LATER') expect(day(due)).toBeGreaterThan(day(NOW));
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
    expect(open).toHaveLength(22);
    expect(new Set(open.map((t) => t.vehicleId)).size).toBe(22);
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
