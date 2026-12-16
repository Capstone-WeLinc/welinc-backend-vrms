import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { buildAbility } from '../../auth/permissions/ability.factory';
import { defaultAbility } from '../../auth/permissions/permissions.fake';
import { PrismaService } from '../../shared/prisma.service';
import { FakeSettings } from '../../settings/settings.fake';
import { FakeEmbeddings } from '../ai/embedding.fake';
import { FakeFleet } from '../integrations/fleet/vmms-fleet.fake';
import { NavCountsService } from './nav-counts.service';
import { ReferralsService } from '../integrations/referrals/referrals.service';
import {
  readView,
  REPAIR_VIEWS,
  viewWhere,
  type ViewCaller,
} from './repair-views';
import { RepairsService } from './repairs.service';
import { readableTickets } from './ticket-access';
import { OPEN_STATUSES } from './ticket-statuses';
import { fakeNotifications } from '../notifications/notifications.fake';

jest.mock('../integrations/vmms-repair-events', () => ({
  queueVmmsRepairEvent: jest.fn().mockResolvedValue({ skipped: 'NOT_LINKED' }),
}));

const role = (code: string) => [{ role: code, system: 'VRMS' }] as never;
const chief = defaultAbility({ sub: 'c', roles: role('CHIEF_MECHANIC') });
const admin = defaultAbility({ sub: 'a', roles: role('ADMIN') });
const mechanic = defaultAbility({ sub: 'm', roles: role('MECHANIC') });
const nobody = buildAbility('x', new Set());

const caller = (
  sub: string,
  ability: ViewCaller['ability'],
  inRoster = false,
): ViewCaller => ({ sub, ability, inRoster });

/** A Prisma stand in that records each count's where; `inRoster` answers the roster lookup. */
function fakePrisma(inRoster: boolean) {
  const prisma = {
    mechanic: {
      findFirst: jest.fn().mockResolvedValue(inRoster ? { id: 'row' } : null),
    },
    // Spec 0049: no ended hold to decide, no hold parts to add
    ticketHold: { findFirst: jest.fn().mockResolvedValue(null) },
    ticketHoldPart: { count: jest.fn().mockResolvedValue(0) },
    repairTicket: {
      count: jest.fn().mockResolvedValue(4),
      findMany: jest.fn().mockResolvedValue([]),
    },
    knowledgeSuggestion: { count: jest.fn().mockResolvedValue(2) },
    referral: {
      count: jest.fn().mockResolvedValue(3),
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest
        .fn()
        .mockResolvedValue([{ status: 'WAITING', _count: { _all: 3 } }]),
    },
    $transaction: jest.fn((queries: Promise<number>[]) => Promise.all(queries)),
  };
  return prisma;
}

const listService = (prisma: ReturnType<typeof fakePrisma>) =>
  new RepairsService(
    prisma as unknown as PrismaService,
    new FakeSettings(),
    new FakeEmbeddings().asService(),
    new FakeFleet().asClient(),
    fakeNotifications(),
  );

// covers: spec 0027 AC-2, AC-4
describe('view presets', () => {
  it('answers 400 VALIDATION_FAILED to an unknown view', () => {
    expect(() => readView('bogus', caller('c', chief))).toThrow(
      BadRequestException,
    );
    try {
      readView('bogus', caller('c', chief));
    } catch (error) {
      expect((error as BadRequestException).getResponse()).toMatchObject({
        code: 'VALIDATION_FAILED',
      });
    }
  });

  it('answers 403 to a view the caller cannot use', () => {
    expect(() => readView('mine', caller('a', admin, false))).toThrow(
      ForbiddenException,
    );
    expect(() => readView('open', caller('m', mechanic))).toThrow(
      ForbiddenException,
    );
    expect(() => readView('sentBack', caller('x', nobody))).toThrow(
      ForbiddenException,
    );
    expect(readView('mine', caller('c', chief, true))).toBe('mine');
    expect(readView('sentBack', caller('m', mechanic))).toBe('sentBack');
  });

  it('leaves the caller’s own tickets out of Waiting for sign off (spec 0014)', () => {
    expect(viewWhere('signoff', 'c')).toEqual({
      repairStatus: RepairStatus.FOR_VERIFICATION,
      assignments: { none: { mechanic: { is: { authUserId: 'c' } } } },
    });
  });

  it('keeps Done to Closed tickets and Sent back to In progress ones with a send back in force', () => {
    expect(JSON.stringify(viewWhere('done', 'm'))).toContain(
      '"repairStatus":"CLOSED"',
    );
    expect(JSON.stringify(viewWhere('done', 'm'))).not.toContain('CANCELLED');
    expect(viewWhere('sentBack', 'm')).toMatchObject({
      AND: [
        { repairStatus: RepairStatus.IN_PROGRESS, sentBackAt: { not: null } },
        expect.anything(),
      ],
    });
  });

  it('narrows the list: the scope stays, the open default gives way to the view, a status applies on top', async () => {
    const prisma = fakePrisma(false);
    await listService(prisma).findAll({ view: 'done' }, mechanic, 'm');
    const where = (
      prisma.repairTicket.count.mock.calls[0] as [
        { where: Record<string, unknown> },
      ]
    )[0].where;

    expect(where.repairStatus).toBeUndefined();
    expect(where.AND).toEqual([
      readableTickets(mechanic),
      viewWhere('done', 'm'),
    ]);

    const withStatus = fakePrisma(false);
    await listService(withStatus).findAll(
      { view: 'open', status: RepairStatus.ASSIGNED },
      chief,
      'c',
    );
    const narrowed = (
      withStatus.repairTicket.count.mock.calls[0] as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(narrowed.repairStatus).toBe(RepairStatus.ASSIGNED);
  });

  it('orders Waiting for sign off oldest waiting first, like the For verification list', async () => {
    const prisma = fakePrisma(false);
    await listService(prisma).findAll({ view: 'signoff', page: 1 }, chief, 'c');
    const args = (
      prisma.repairTicket.findMany.mock.calls[0] as [{ orderBy: unknown }]
    )[0];

    expect(args.orderBy).toEqual([{ statusChangedAt: 'asc' }, { id: 'asc' }]);
  });

  it('checks the roster for mine before the list runs', async () => {
    const prisma = fakePrisma(false);
    await expect(
      listService(prisma).findAll({ view: 'mine' }, chief, 'c'),
    ).rejects.toThrow(ForbiddenException);
    expect(prisma.repairTicket.count).not.toHaveBeenCalled();
  });

  it('offers a view for every sidebar sub page', () => {
    expect(REPAIR_VIEWS).toEqual([
      'open',
      'signoff',
      'mine',
      'active',
      'sentBack',
      'done',
      'atShop',
      'onhold',
    ]);
    expect(OPEN_STATUSES).not.toContain(RepairStatus.CLOSED);
  });
});

// covers: spec 0027 AC-5, AC-7
describe('NavCountsService', () => {
  /** The where of each count, in order. */
  const wheres = (prisma: ReturnType<typeof fakePrisma>) =>
    prisma.repairTicket.count.mock.calls.map(
      (call) => (call as [{ where: unknown }])[0].where,
    );

  it('gives a chief in the roster open, signoff, on hold, at shops and mine, the suggestions and the waiting referrals', async () => {
    const prisma = fakePrisma(true);
    const counts = await new NavCountsService(
      prisma as unknown as PrismaService,
    ).counts('c', chief);

    expect(counts).toEqual({
      open: 4,
      signoff: 4,
      onhold: 4,
      atShop: 4,
      mine: 4,
      suggestions: 2,
      referrals: 3,
    });
  });

  // Spec 0046, AC-13: All open and Waiting for sign off follow the picker, Assigned to me doesn't
  it('narrows only the shared counts to the picked garage', async () => {
    const prisma = fakePrisma(true);
    await new NavCountsService(prisma as unknown as PrismaService).counts(
      'c',
      chief,
      'g1',
    );
    const picked = { garageId: { in: ['g1'] } };
    const [open, signoff, onhold, atShop, mine] = wheres(prisma) as {
      AND: unknown[];
    }[];
    expect(open.AND).toContainEqual(picked);
    expect(signoff.AND).toContainEqual(picked);
    // Spec 0049, AC-20: On hold follows the picker too
    expect(onhold.AND).toContainEqual(picked);
    expect(atShop.AND).toContainEqual(picked);
    expect(mine.AND).not.toContainEqual(picked);
  });

  it('gives an admin outside the roster no mine', async () => {
    const prisma = fakePrisma(false);
    const counts = await new NavCountsService(
      prisma as unknown as PrismaService,
    ).counts('a', admin);

    expect(Object.keys(counts).sort()).toEqual([
      'atShop',
      'onhold',
      'open',
      'referrals',
      'signoff',
      'suggestions',
    ]);
  });

  it('gives a mechanic active and sentBack only, with no count for Done', async () => {
    const prisma = fakePrisma(true);
    const counts = await new NavCountsService(
      prisma as unknown as PrismaService,
    ).counts('m', mechanic);

    expect(counts).toEqual({ active: 4, sentBack: 4 });
    expect(prisma.knowledgeSuggestion.count).not.toHaveBeenCalled();
    // No integration.respond: no referrals key, and no query for it
    expect(prisma.referral.count).not.toHaveBeenCalled();
  });

  it('gives a user with no VRMS keys {}, never an error', async () => {
    const prisma = fakePrisma(false);

    await expect(
      new NavCountsService(prisma as unknown as PrismaService).counts(
        'x',
        nobody,
      ),
    ).resolves.toEqual({});
    expect(prisma.repairTicket.count).not.toHaveBeenCalled();
  });

  it('counts each view with the where its list uses, so a count equals the list total', async () => {
    for (const [sub, ability, views] of [
      ['c', chief, ['open', 'signoff', 'onhold', 'atShop', 'mine']],
      ['m', mechanic, ['active', 'sentBack']],
    ] as const) {
      const counts = fakePrisma(true);
      await new NavCountsService(counts as unknown as PrismaService).counts(
        sub,
        ability,
      );

      for (const [index, view] of views.entries()) {
        const list = fakePrisma(true);
        await listService(list).findAll({ view }, ability, sub);
        // The On hold list sorts in memory, so it reads its rows instead of a count
        const listWhere = (
          (list.repairTicket.count.mock.calls[0] ??
            list.repairTicket.findMany.mock.calls[0]) as [
            { where: { AND: unknown } },
          ]
        )[0].where;
        expect(wheres(counts)[index]).toEqual({ AND: listWhere.AND });
      }
    }
  });

  it('counts the waiting referrals with the where the Referrals list uses, picker included', async () => {
    const counts = fakePrisma(true);
    const nav = await new NavCountsService(
      counts as unknown as PrismaService,
    ).counts('c', chief, 'g1');
    const list = fakePrisma(true);
    const referrals = await new ReferralsService(
      list as unknown as PrismaService,
      {} as never,
      {} as never,
    ).list({ garageId: 'g1' }, chief);
    const countWhere = (
      counts.referral.count.mock.calls[0] as [{ where: unknown }]
    )[0].where;
    // The list counts every status over the same scope, and its waiting group is that same count
    const listWhere = (
      list.referral.groupBy.mock.calls[0] as [{ where: object }]
    )[0].where;
    expect(countWhere).toEqual({ ...listWhere, status: 'WAITING' });
    expect(countWhere).toEqual({
      vehicle: { garageId: { in: ['g1'] } },
      status: 'WAITING',
    });
    expect(nav.referrals).toBe(referrals.counts.waiting);
  });
});
