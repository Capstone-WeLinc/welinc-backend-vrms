import { BadRequestException, NotFoundException } from '@nestjs/common';
import { UserRole } from '../../auth/built-in-roles.testing';
import { defaultAbility } from '../../auth/permissions/permissions.fake';
import type { PrismaService } from '../../shared/prisma.service';
import {
  clampSeenAt,
  SEEN_FUTURE_MARGIN_MS,
  TicketViewsService,
} from './ticket-views.service';
import {
  FINISHED_VIEWS_DAYS,
  STALE_VIEWS_DAYS,
  TicketViewsRetentionJob,
} from './ticket-views-retention.job';

// covers: spec 0037 AC-14, AC-15, AC-17, AC-18

const caller = (sub: string, ...roles: UserRole[]) => ({
  sub,
  email: `${sub}@welinc.com`,
  name: sub,
  roles: roles.map((role) => ({ role, system: 'VRMS' })),
  system: 'VRMS',
});
const admin = defaultAbility(caller('admin', UserRole.ADMIN));
const mechanic = defaultAbility(caller('mech', UserRole.MECHANIC));

const NOW = new Date('2026-12-04T10:00:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

describe('clampSeenAt (AC-14)', () => {
  it('keeps a time in the past', () => {
    expect(clampSeenAt(at(-60_000), NOW)).toEqual(at(-60_000));
  });
  it('stores a small lead as now', () => {
    expect(clampSeenAt(at(SEEN_FUTURE_MARGIN_MS), NOW)).toEqual(NOW);
  });
  it('answers 400 more than 5 s ahead', () => {
    expect(() => clampSeenAt(at(SEEN_FUTURE_MARGIN_MS + 1), NOW)).toThrow(
      BadRequestException,
    );
  });
});

describe('TicketViewsService.markSeen (AC-14, AC-18)', () => {
  const make = (readable: number) => {
    const count = jest.fn().mockResolvedValue(readable);
    const executeRaw = jest.fn().mockResolvedValue(1);
    const service = new TicketViewsService({
      repairTicket: { count },
      $executeRaw: executeRaw,
    } as unknown as PrismaService);
    return { service, count, executeRaw };
  };

  it('answers 404 for a ticket the caller may not read, and writes nothing', async () => {
    const { service, executeRaw } = make(0);
    await expect(
      service.markSeen('t1', 'u1', at(-1000), mechanic, NOW),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('upserts forward only, in one statement', async () => {
    const { service, executeRaw } = make(1);
    await service.markSeen('t1', 'u1', at(-1000), admin, NOW);
    const sql = (executeRaw.mock.calls[0] as [TemplateStringsArray])[0].join(
      '?',
    );
    expect(sql).toContain('GREATEST(ticket_views.last_seen_at');
    expect(sql).toContain('ON CONFLICT (user_id, repair_ticket_id)');
  });

  it('rejects a time too far ahead before touching the database', async () => {
    const { service, count } = make(1);
    await expect(
      service.markSeen('t1', 'u1', at(60_000), admin, NOW),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(count).not.toHaveBeenCalled();
  });
});

describe('TicketViewsService.changedSince (AC-15)', () => {
  const make = (
    views: { repairTicketId: string; lastSeenAt: Date }[],
    newest: { repairTicketId: string | null; at: Date }[],
  ) => {
    const groupBy = jest.fn().mockResolvedValue(
      newest.map((n) => ({
        repairTicketId: n.repairTicketId,
        _max: { createdAt: n.at },
      })),
    );
    const service = new TicketViewsService({
      ticketView: { findMany: jest.fn().mockResolvedValue(views) },
      auditLog: { groupBy },
    } as unknown as PrismaService);
    return { service, groupBy };
  };

  it('is changed only when a views row exists and a newer row follows it', async () => {
    const { service } = make(
      [
        { repairTicketId: 'a', lastSeenAt: at(-1000) },
        { repairTicketId: 'b', lastSeenAt: at(-1000) },
      ],
      [
        { repairTicketId: 'a', at: at(-500) },
        { repairTicketId: 'b', at: at(-2000) },
      ],
    );
    const changed = await service.changedSince('u1', ['a', 'b', 'c'], admin);
    expect([...changed]).toEqual(['a']);
  });

  it('shows nothing for a ticket never opened, and asks nothing of the audit log', async () => {
    const { service, groupBy } = make([], []);
    expect((await service.changedSince('u1', ['c'], admin)).size).toBe(0);
    expect(groupBy).not.toHaveBeenCalled();
  });

  it("leaves out the person's own rows, and counts system rows", async () => {
    const { service, groupBy } = make(
      [{ repairTicketId: 'a', lastSeenAt: at(-1000) }],
      [],
    );
    await service.changedSince('u1', ['a'], admin);
    const where = JSON.stringify(
      (groupBy.mock.calls[0] as [{ where: unknown }])[0].where,
    );
    expect(where).toContain('"actorUserId":null');
    expect(where).toContain('"actorUserId":{"not":"u1"}');
  });

  it('hides cost and document events from a caller without ticket.costs.view', async () => {
    const asMech = make([{ repairTicketId: 'a', lastSeenAt: at(-1000) }], []);
    await asMech.service.changedSince('u1', ['a'], mechanic);
    const asAdmin = make([{ repairTicketId: 'a', lastSeenAt: at(-1000) }], []);
    await asAdmin.service.changedSince('u1', ['a'], admin);
    const text = (g: jest.Mock) =>
      JSON.stringify((g.mock.calls[0] as [{ where: unknown }])[0].where);
    expect(text(asMech.groupBy)).toContain('COST_UPDATE');
    expect(text(asAdmin.groupBy)).not.toContain('COST_UPDATE');
  });
});

describe('TicketViewsRetentionJob (AC-17)', () => {
  it('deletes finished tickets after 30 days and stale views after 180, in one statement', async () => {
    const executeRaw = jest.fn().mockResolvedValue(3);
    const job = new TicketViewsRetentionJob({
      $executeRaw: executeRaw,
    } as unknown as PrismaService);
    await expect(job.run(NOW)).resolves.toBe(3);
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [strings, finished, stale] = executeRaw.mock.calls[0] as [
      TemplateStringsArray,
      Date,
      Date,
    ];
    expect(strings.join('?')).toContain("IN ('CLOSED', 'CANCELLED')");
    expect(+finished).toBe(+NOW - FINISHED_VIEWS_DAYS * 86_400_000);
    expect(+stale).toBe(+NOW - STALE_VIEWS_DAYS * 86_400_000);
  });

  it('reports a failure and answers 0', async () => {
    const job = new TicketViewsRetentionJob({
      $executeRaw: jest.fn().mockRejectedValue(new Error('down')),
    } as unknown as PrismaService);
    await expect(job.run(NOW)).resolves.toBe(0);
  });
});
