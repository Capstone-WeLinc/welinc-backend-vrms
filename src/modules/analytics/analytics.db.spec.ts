import { ForbiddenException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  buildAbility,
  type AppAbility,
} from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import { OutcomesService } from '../ai/outcomes/outcomes.service';
import { ReportsService } from '../reports/reports.service';
import { AnalyticsNumbersService } from './analytics-numbers.service';

// covers: spec 0043 AC-5, AC-6, AC-7, AC-9, AC-12, AC-14, AC-15, AC-16, and spec 0041 AC-6, AC-9, AC-11.
// Needs AI_JOBS_DB_URL (throwaway database); uses isolated 2022 dates and tagged entities, cleaned up after.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('Analytics numbers and report outcomes (DB)', () => {
  let db: PrismaClient;
  let analytics: AnalyticsNumbersService;
  let reports: ReportsService;
  let outcomes: OutcomesService;
  const settings = new FakeSettings();

  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const viewerUserId = '11111111-2222-4333-8444-555555555555';
  const otherUserId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  const now = new Date('2026-12-08T06:00:00.000Z');

  const abilityFor = (userId: string, ...keys: PermissionKey[]): AppAbility =>
    buildAbility(userId, new Set(keys));

  const admin = abilityFor(
    viewerUserId,
    'analytics.view',
    'reports.view',
    'ticket.view',
    'ticket.view_all',
    'ticket.costs.view',
    'ticket.outsource.costs',
  );

  const ids = {
    garageA: '',
    garageB: '',
    inactiveVisibleGarage: '',
    inactiveHiddenGarage: '',
    catBrakes: '',
    catElec: '',
    inactiveHiddenCat: '',
    outsourceReason: '',
    mechanicViewer: '',
    vehicles: [] as string[],
    entries: [] as string[],
    tickets: [] as string[],
  };

  // Isolated Manila month: May 2022 [2022-05-01, 2022-06-01), previous Apr 2022 [2022-04-01, 2022-05-01)
  const mayDay = (day: number, hourUtc = 4) =>
    new Date(
      `2022-05-${String(day).padStart(2, '0')}T${String(hourUtc).padStart(2, '0')}:00:00.000Z`,
    );
  const aprDay = (day: number, hourUtc = 4) =>
    new Date(
      `2022-04-${String(day).padStart(2, '0')}T${String(hourUtc).padStart(2, '0')}:00:00.000Z`,
    );

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    const prisma = db as unknown as PrismaService;
    analytics = new AnalyticsNumbersService(prisma, settings);
    reports = new ReportsService(prisma, settings);
    outcomes = new OutcomesService(prisma, settings);

    ids.garageA = (
      await db.garage.create({ data: { name: `AN A ${tag}` } })
    ).id;
    ids.garageB = (
      await db.garage.create({ data: { name: `AN B ${tag}` } })
    ).id;
    ids.inactiveVisibleGarage = (
      await db.garage.create({
        data: { name: `AN IV ${tag}`, isActive: false },
      })
    ).id;
    ids.inactiveHiddenGarage = (
      await db.garage.create({
        data: { name: `AN IH ${tag}`, isActive: false },
      })
    ).id;

    ids.catBrakes = (
      await db.issueCategory.create({
        data: {
          name: `AN Brakes ${tag}`,
          nameKey: `an brakes ${tag.toLowerCase()}`,
          sortOrder: 901,
        },
      })
    ).id;
    ids.catElec = (
      await db.issueCategory.create({
        data: {
          name: `AN Elec ${tag}`,
          nameKey: `an elec ${tag.toLowerCase()}`,
          sortOrder: 902,
        },
      })
    ).id;
    ids.inactiveHiddenCat = (
      await db.issueCategory.create({
        data: {
          name: `AN Hidden ${tag}`,
          nameKey: `an hidden ${tag.toLowerCase()}`,
          isActive: false,
          sortOrder: 903,
        },
      })
    ).id;

    ids.outsourceReason = (
      await db.lookupValue.create({
        data: {
          list: 'outsource_reason',
          name: `AN Reason ${tag}`,
          nameKey: `an reason ${tag.toLowerCase()}`,
          sortOrder: 99,
        },
      })
    ).id;

    ids.mechanicViewer = (
      await db.mechanic.create({
        data: {
          authUserId: viewerUserId,
          name: `AN Mech ${tag}`,
          email: `an-${tag.toLowerCase()}@welinc.com`,
        },
      })
    ).id;

    for (let i = 1; i <= 3; i++) {
      const v = await db.vehicle.create({
        data: {
          plateNumber: `AN${i}${tag}`,
          make: 'Isuzu',
          model: `Elf ${i}`,
        },
      });
      ids.vehicles.push(v.id);
    }

    const entry = await db.knowledgeEntry.create({
      data: {
        name: `AN Guide ${tag}`,
        nameKey: `an guide ${tag.toLowerCase()}`,
        categoryId: ids.catBrakes,
        status: 'ACTIVE',
        version: 1,
        symptoms: 's',
        suggestedPriority: 'HIGH',
        createdByEmail: 'a@welinc.com',
        updatedByEmail: 'a@welinc.com',
        steps: { create: [{ position: 1, text: 'step 1' }] },
      },
    });
    ids.entries.push(entry.id);

    // ── Seed 4 previous-period closed tickets in Garage A (April 2022, below minRepairs=5) ──
    const aprIssues: string[] = [];
    for (let i = 0; i < 4; i++) {
      const t = await db.repairTicket.create({
        data: {
          repairNumber: `AN-APR-${i}-${tag}`,
          repairStatus: 'CLOSED',
          vehicleId: ids.vehicles[0],
          garageId: ids.garageA,
          odometer: 1000 + i,
          createdAt: aprDay(2 + i),
          dueAt: aprDay(5 + i),
          closedAt: aprDay(4 + i),
          partsCost: 100,
          laborCost: 50,
          outsourcedCost: 0,
          totalCost: 150,
          issues: {
            create: [
              {
                description: `Apr issue ${i} ${tag}`,
                categoryId: ids.catBrakes,
              },
            ],
          },
        },
        include: { issues: true },
      });
      ids.tickets.push(t.id);
      aprIssues.push(t.issues[0].id);
    }

    // ── Seed 5 current-period closed tickets in Garage A (May 2022, reaches minRepairs=5) ──
    // T1: on time, sent-back issue (misses first time), assigned to viewer, has CLOSED shop job (outside)
    const t1 = await db.repairTicket.create({
      data: {
        repairNumber: `AN-MAY-1-${tag}`,
        repairStatus: 'CLOSED',
        vehicleId: ids.vehicles[0],
        garageId: ids.garageA,
        odometer: 2001,
        createdAt: mayDay(1),
        dueAt: mayDay(4),
        closedAt: mayDay(3), // 2.0 days, ON_TIME
        partsCost: 1000,
        laborCost: 500,
        outsourcedCost: 2000,
        totalCost: 3500,
        assignments: { create: [{ mechanicId: ids.mechanicViewer }] },
        issues: {
          create: [
            {
              description: `Sent back ${tag}`,
              categoryId: ids.catBrakes,
              firstReturnedAt: mayDay(2),
            },
          ],
        },
      },
      include: { issues: true },
    });
    ids.tickets.push(t1.id);

    await db.outsourcedJob.create({
      data: {
        repairTicketId: t1.id,
        sequence: 1,
        vmmsProviderId: '00000000-0000-4000-8000-000000000099',
        shopName: `Shop ${tag}`,
        reasonId: ids.outsourceReason,
        reasonName: 'Heavy',
        freeMechanicsAtSend: 0,
        workRequested: 'work',
        sentAt: mayDay(1),
        expectedAt: mayDay(3),
        returnedAt: mayDay(2),
        finalCost: 2000,
        state: 'CLOSED',
        sentByUserId: otherUserId,
        sentByName: 'Admin',
      },
    });

    // T2: late, issue will get a later non-cancelled repeat (misses first time), shop job PULLED_BACK (in house!)
    const t2 = await db.repairTicket.create({
      data: {
        repairNumber: `AN-MAY-2-${tag}`,
        repairStatus: 'CLOSED',
        vehicleId: ids.vehicles[0],
        garageId: ids.garageA,
        odometer: 2002,
        createdAt: mayDay(5),
        dueAt: mayDay(6),
        closedAt: mayDay(8), // 3.0 days, LATE
        partsCost: 400,
        laborCost: 200,
        outsourcedCost: 0,
        totalCost: 600,
        issues: {
          create: [
            {
              description: `Repeated later ${tag}`,
              categoryId: ids.catBrakes,
            },
          ],
        },
      },
      include: { issues: true },
    });
    ids.tickets.push(t2.id);

    await db.outsourcedJob.create({
      data: {
        repairTicketId: t2.id,
        sequence: 1,
        vmmsProviderId: '00000000-0000-4000-8000-000000000099',
        shopName: `Shop ${tag}`,
        reasonId: ids.outsourceReason,
        reasonName: 'Heavy',
        freeMechanicsAtSend: 0,
        workRequested: 'work',
        sentAt: mayDay(5),
        expectedAt: mayDay(7),
        endedAt: mayDay(6),
        endReason: 'Pulled back',
        state: 'PULLED_BACK',
        sentByUserId: otherUserId,
        sentByName: 'Admin',
      },
    });

    // T3: on time, issue whose later repeat is on a CANCELLED ticket (counts as fixed!)
    // Also carries isRepeatRepair=true from old count rule, while repeat_of_issue_id is NULL (must NOT count as comeback!)
    const t3 = await db.repairTicket.create({
      data: {
        repairNumber: `AN-MAY-3-${tag}`,
        repairStatus: 'CLOSED',
        vehicleId: ids.vehicles[1],
        garageId: ids.garageA,
        odometer: 2003,
        isRepeatRepair: true,
        createdAt: mayDay(9),
        dueAt: mayDay(11),
        closedAt: mayDay(10), // 1.0 day, ON_TIME
        partsCost: 300,
        laborCost: 100,
        outsourcedCost: 0,
        totalCost: 400,
        issues: {
          create: [
            {
              description: `Cancelled repeat target ${tag}`,
              categoryId: ids.catBrakes,
            },
          ],
        },
      },
      include: { issues: true },
    });
    ids.tickets.push(t3.id);
    const cancelledTargetIssue = t3.issues[0];

    // T6: on time, guide not followed (followedKnownFix=false -> still counts as fixed in Analytics AC-6!)
    const t6 = await db.repairTicket.create({
      data: {
        repairNumber: `AN-MAY-6-${tag}`,
        repairStatus: 'CLOSED',
        vehicleId: ids.vehicles[1],
        garageId: ids.garageA,
        odometer: 2007,
        createdAt: mayDay(22),
        dueAt: mayDay(25),
        closedAt: mayDay(24), // 2.0 days, ON_TIME
        partsCost: 100,
        laborCost: 50,
        outsourcedCost: 0,
        totalCost: 150,
        issues: {
          create: [
            {
              description: `Guide not followed ${tag}`,
              categoryId: ids.catBrakes,
              knowledgeEntryId: entry.id,
              followedKnownFix: false,
            },
          ],
        },
      },
      include: { issues: true },
    });
    ids.tickets.push(t6.id);

    // Cancelled ticket pointing back to T3's issue -> must NOT make T3 miss Fixed first time
    const tCancelled = await db.repairTicket.create({
      data: {
        repairNumber: `AN-MAY-CANC-${tag}`,
        repairStatus: 'CANCELLED',
        vehicleId: ids.vehicles[1],
        garageId: ids.garageA,
        odometer: 2004,
        createdAt: mayDay(12),
        closedAt: mayDay(12),
        cancellationReason: 'Wrong truck',
        issues: {
          create: [
            {
              description: `Cancelled comeback ${tag}`,
              categoryId: ids.catBrakes,
              repeatOfIssueId: cancelledTargetIssue.id,
            },
          ],
        },
      },
    });
    ids.tickets.push(tCancelled.id);

    // T4: on time, multi-type ticket! Brakes issue is a repeat of T2's issue; Electrical issue is NOT a repeat
    const t4 = await db.repairTicket.create({
      data: {
        repairNumber: `AN-MAY-4-${tag}`,
        repairStatus: 'CLOSED',
        vehicleId: ids.vehicles[0],
        garageId: ids.garageA,
        odometer: 2005,
        createdAt: mayDay(14),
        dueAt: mayDay(17),
        closedAt: mayDay(16), // 2.0 days, ON_TIME
        partsCost: 500,
        laborCost: 250,
        outsourcedCost: 0,
        totalCost: 750,
        issues: {
          create: [
            {
              description: `Brakes comeback ${tag}`,
              categoryId: ids.catBrakes,
              repeatOfIssueId: t2.issues[0].id,
            },
            {
              description: `Elec fresh ${tag}`,
              categoryId: ids.catElec,
            },
          ],
        },
      },
      include: { issues: true },
    });
    ids.tickets.push(t4.id);

    // T5: on time, untyped issue (No type) + Electrical repeat of an April issue
    const t5 = await db.repairTicket.create({
      data: {
        repairNumber: `AN-MAY-5-${tag}`,
        repairStatus: 'CLOSED',
        vehicleId: ids.vehicles[2],
        garageId: ids.garageA,
        odometer: 2006,
        createdAt: mayDay(18),
        dueAt: mayDay(21),
        closedAt: mayDay(20), // 2.0 days, ON_TIME
        partsCost: 200,
        laborCost: 100,
        outsourcedCost: 0,
        totalCost: 300,
        issues: {
          create: [
            {
              description: `Elec comeback ${tag}`,
              categoryId: ids.catElec,
              repeatOfIssueId: aprIssues[0],
            },
            {
              description: `Untyped ${tag}`,
              categoryId: null,
            },
          ],
        },
      },
      include: { issues: true },
    });
    ids.tickets.push(t5.id);

    // ── Garage B: only 2 closed tickets in May 2022 (below minRepairs=5) ──
    for (let i = 0; i < 2; i++) {
      const tb = await db.repairTicket.create({
        data: {
          repairNumber: `AN-GB-${i}-${tag}`,
          repairStatus: 'CLOSED',
          vehicleId: ids.vehicles[2],
          garageId: ids.garageB,
          odometer: 3000 + i,
          createdAt: mayDay(10 + i),
          dueAt: mayDay(12 + i),
          closedAt: mayDay(14 + i), // 4.0 days, LATE
          partsCost: 100,
          laborCost: 100,
          outsourcedCost: 0,
          totalCost: 200,
          issues: {
            create: [
              {
                description: `GB issue ${i} ${tag}`,
                categoryId: ids.catElec,
              },
            ],
          },
        },
      });
      ids.tickets.push(tb.id);
    }

    // ── Inactive garages & category for /choices scope leak test ──
    const tVisibleInactive = await db.repairTicket.create({
      data: {
        repairNumber: `AN-IV-${tag}`,
        repairStatus: 'CLOSED',
        vehicleId: ids.vehicles[1],
        garageId: ids.inactiveVisibleGarage,
        odometer: 4001,
        createdAt: aprDay(10),
        closedAt: aprDay(11),
        assignments: { create: [{ mechanicId: ids.mechanicViewer }] },
        issues: {
          create: [
            {
              description: `Visible inactive ${tag}`,
              categoryId: ids.catBrakes,
            },
          ],
        },
      },
    });
    ids.tickets.push(tVisibleInactive.id);

    const tHiddenInactive = await db.repairTicket.create({
      data: {
        repairNumber: `AN-IH-${tag}`,
        repairStatus: 'CLOSED',
        vehicleId: ids.vehicles[2],
        garageId: ids.inactiveHiddenGarage,
        odometer: 4002,
        createdAt: aprDay(12),
        closedAt: aprDay(13),
        issues: {
          create: [
            {
              description: `Hidden inactive ${tag}`,
              categoryId: ids.inactiveHiddenCat,
            },
          ],
        },
      },
    });
    ids.tickets.push(tHiddenInactive.id);

    // ── AI suggestions in May 2022 (5 KNOWN_FIX MEANING shown, 3 accepted; 1 LINKED ignored) ──
    const suggestionIssues = [
      t1.issues[0].id,
      t2.issues[0].id,
      t3.issues[0].id,
      t6.issues[0].id,
      t4.issues[0].id,
      t4.issues[1].id,
    ];
    const baseSuggestion = {
      kind: 'KNOWN_FIX' as const,
      knowledgeEntryId: entry.id,
      aiStatus: 'READY' as const,
      inputHash: 'b'.repeat(64),
      embedModel: 'm',
      trigger: 'BACKGROUND' as const,
    };
    await db.aiIssueSuggestion.createMany({
      data: [
        {
          ...baseSuggestion,
          repairTicketId: t1.id,
          repairIssueId: suggestionIssues[0],
          matchBy: 'MEANING',
          shownAt: mayDay(2),
          acceptedAt: mayDay(2),
        },
        {
          ...baseSuggestion,
          repairTicketId: t2.id,
          repairIssueId: suggestionIssues[1],
          matchBy: 'MEANING',
          shownAt: mayDay(6),
          acceptedAt: mayDay(6),
        },
        {
          ...baseSuggestion,
          repairTicketId: t3.id,
          repairIssueId: suggestionIssues[2],
          matchBy: 'MEANING',
          shownAt: mayDay(9),
          acceptedAt: mayDay(9),
        },
        {
          ...baseSuggestion,
          repairTicketId: t6.id,
          repairIssueId: suggestionIssues[3],
          matchBy: 'MEANING',
          shownAt: mayDay(10),
        },
        {
          ...baseSuggestion,
          repairTicketId: t4.id,
          repairIssueId: suggestionIssues[4],
          matchBy: 'MEANING',
          shownAt: mayDay(15),
        },
        {
          ...baseSuggestion,
          repairTicketId: t4.id,
          repairIssueId: suggestionIssues[5],
          matchBy: 'LINKED',
          shownAt: mayDay(15),
          acceptedAt: mayDay(15),
        },
      ],
    });
  });

  afterAll(async () => {
    await db.repairTicket.deleteMany({ where: { id: { in: ids.tickets } } });
    await db.knowledgeEntry.deleteMany({ where: { id: { in: ids.entries } } });
    await db.mechanic.deleteMany({ where: { id: ids.mechanicViewer } });
    await db.vehicle.deleteMany({ where: { id: { in: ids.vehicles } } });
    await db.lookupValue.deleteMany({ where: { id: ids.outsourceReason } });
    await db.issueCategory.deleteMany({
      where: {
        id: { in: [ids.catBrakes, ids.catElec, ids.inactiveHiddenCat] },
      },
    });
    await db.garage.deleteMany({
      where: {
        id: {
          in: [
            ids.garageA,
            ids.garageB,
            ids.inactiveVisibleGarage,
            ids.inactiveHiddenGarage,
          ],
        },
      },
    });
    await db.$disconnect();
  });

  const mayQuery = {
    period: 'custom' as const,
    from: '2022-05-01',
    to: '2022-06-01',
  };

  it('matches Completed repairs and Repair costs for the same dates, garage and issue type (AC-5)', async () => {
    const filter = {
      ...mayQuery,
      garageId: ids.garageA,
      categoryId: ids.catBrakes,
    };
    const nums = await analytics.numbers(filter, admin, viewerUserId, now);
    const completed = await reports.preview(
      'completed-repairs',
      filter,
      admin,
      viewerUserId,
      now,
    );
    const costs = await reports.preview(
      'repair-costs',
      { ...filter, group: 'month' },
      admin,
      viewerUserId,
      now,
    );

    const byKey = Object.fromEntries(nums.numbers.map((n) => [n.key, n]));
    const tile = (list: typeof completed.summary, id: string) =>
      list.find((s) => s.id === id)?.value ?? null;

    expect(byKey.closed.value).toBe(tile(completed.summary, 'closed'));
    expect(byKey.days.value).toBe(tile(completed.summary, 'avgTurnaround'));
    expect(Math.round(byKey.ontime.value! * 10) / 10).toBe(
      tile(completed.summary, 'onTimePercent'),
    );
    expect(byKey.spend.value).toBe(tile(costs.summary, 'totalSpend'));
  });

  it('computes Fixed first time: sent back and non-cancelled repeat miss; cancelled repeat and unfollowed guide count as fixed (AC-6)', async () => {
    // Garage A, Brakes in May 2022 has 5 issues across T1, T2, T3, T4, T6:
    // T1 (sent back -> miss), T2 (repeated on T4 -> miss), T3 (repeated on CANCELLED -> fixed),
    // T6 (guide followedKnownFix=false -> fixed), T4 (Brakes repeat itself, not sent back or repeated -> fixed)
    const detail = await analytics.number(
      'first',
      { ...mayQuery, garageId: ids.garageA, categoryId: ids.catBrakes },
      admin,
      viewerUserId,
      now,
    );
    expect(detail.sample).toBe(5);
    expect(detail.value).toBe(60); // 3 of 5 fixed first time

    // Completed repairs fixedFirstTime=no returns T1 and T2; fixedFirstTime=yes returns T3, T4 and T6
    const missed = await reports.preview(
      'completed-repairs',
      {
        ...mayQuery,
        garageId: ids.garageA,
        categoryId: ids.catBrakes,
        fixedFirstTime: 'no',
      },
      admin,
      viewerUserId,
      now,
    );
    expect(missed.rows.map((r) => String(r.ticketId)).sort()).toEqual([
      `AN-MAY-1-${tag}`,
      `AN-MAY-2-${tag}`,
    ]);

    const fixed = await reports.preview(
      'completed-repairs',
      {
        ...mayQuery,
        garageId: ids.garageA,
        categoryId: ids.catBrakes,
        fixedFirstTime: 'yes',
      },
      admin,
      viewerUserId,
      now,
    );
    expect(fixed.rows.map((r) => String(r.ticketId)).sort()).toEqual([
      `AN-MAY-3-${tag}`,
      `AN-MAY-4-${tag}`,
      `AN-MAY-6-${tag}`,
    ]);
  });

  it('hides rates below minRepairs (4 repairs in previous window) and shows them at 5+, while totals always show (AC-7)', async () => {
    const nums = await analytics.numbers(
      { ...mayQuery, garageId: ids.garageA },
      admin,
      viewerUserId,
      now,
    );
    const byKey = Object.fromEntries(nums.numbers.map((n) => [n.key, n]));

    // Previous period (Apr 2022) has 4 repairs -> rates/averages have previous=null, previousSample=4; totals show!
    expect(byKey.closed.previousSample).toBe(4);
    expect(byKey.closed.previous).toBe(4);
    expect(byKey.spend.previous).toBe(600);
    expect(byKey.days.previousSample).toBe(4);
    expect(byKey.days.previous).toBeNull();
    expect(byKey.ontime.previous).toBeNull();
    expect(byKey.repeat.previous).toBeNull();
    expect(byKey.first.previous).toBeNull();

    // Current period (May 2022) has 6 repairs -> all rates and averages show!
    expect(byKey.closed.value).toBe(6);
    expect(byKey.days.value).toBe(2);
    expect(byKey.ontime.value).toBeCloseTo((5 / 6) * 100, 8);
    expect(byKey.repeat.value).toBeCloseTo((2 / 6) * 100, 8); // T4 and T5 (T3's isRepeatRepair=true is ignored)

    // In By garage across all garages in May 2022: Garage A (6 repairs) comes before Garage B (2 repairs -> value null, last)
    const daysDetail = await analytics.number(
      'days',
      mayQuery,
      admin,
      viewerUserId,
      now,
    );
    expect(daysDetail.garages.map((g) => [g.id, g.value, g.sample])).toEqual([
      [ids.garageA, 2, 6],
      [ids.garageB, null, 2],
    ]);
  });

  it('splits closed into In house and Outside shop by CLOSED shop job only (AC-12)', async () => {
    // Garage A has 6 tickets: T1 has CLOSED shop job (outside=1); T2 has PULLED_BACK shop job (inHouse!)
    const closedDetail = await analytics.number(
      'closed',
      { ...mayQuery, garageId: ids.garageA },
      admin,
      viewerUserId,
      now,
    );
    const totalInHouse = closedDetail.series.reduce(
      (sum, p) => sum + (p.parts && 'inHouse' in p.parts ? p.parts.inHouse : 0),
      0,
    );
    const totalOutside = closedDetail.series.reduce(
      (sum, p) => sum + (p.parts && 'outside' in p.parts ? p.parts.outside : 0),
      0,
    );
    expect(totalOutside).toBe(1);
    expect(totalInHouse).toBe(5);
  });

  it('matches repeatRepair=yes with an issue type to the repeat count, and updates Repair tickets and Repairs per vehicle (AC-14)', async () => {
    // Under Electrical in Garage A: T4 (Brakes repeat, Electrical fresh) and T5 (Electrical repeat)
    // Only T5 is an Electrical comeback!
    const completedElecRepeats = await reports.preview(
      'completed-repairs',
      {
        ...mayQuery,
        garageId: ids.garageA,
        categoryId: ids.catElec,
        repeatRepair: 'yes',
      },
      admin,
      viewerUserId,
      now,
    );
    expect(completedElecRepeats.rows.map((r) => String(r.ticketId))).toEqual([
      `AN-MAY-5-${tag}`,
    ]);

    // In By issue type on `repeat` for Garage A: No type shows as "No type" with id null
    const repeatDetail = await analytics.number(
      'repeat',
      { ...mayQuery, garageId: ids.garageA },
      admin,
      viewerUserId,
      now,
    );
    expect(repeatDetail.issueTypes).toContainEqual({
      id: null,
      name: 'No type',
      value: null,
      sample: 1,
    });

    // Repair tickets with categoryId=Elec marks T4 as No and T5 as Yes in `repeatRepair`
    const ticketRows = await reports.preview(
      'repair-tickets',
      {
        ...mayQuery,
        dateBy: 'closed',
        garageId: ids.garageA,
        categoryId: ids.catElec,
        cols: 'ticketId,repeatRepair',
      },
      admin,
      viewerUserId,
      now,
    );
    expect(
      Object.fromEntries(
        ticketRows.rows.map((r) => [r.ticketId, r.repeatRepair]),
      ),
    ).toEqual({
      [`AN-MAY-4-${tag}`]: 'No',
      [`AN-MAY-5-${tag}`]: 'Yes',
    });

    // Repairs per vehicle with categoryId=Elec counts 0 comebacks on vehicle 1 (T4) and 1 on vehicle 3 (T5)
    const perVehicle = await reports.preview(
      'repairs-per-vehicle',
      {
        ...mayQuery,
        garageId: ids.garageA,
        categoryId: ids.catElec,
      },
      admin,
      viewerUserId,
      now,
    );
    expect(
      Object.fromEntries(
        perVehicle.rows.map((r) => [r.plate, r.repeatRepairs]),
      ),
    ).toEqual({
      [`AN1${tag}`]: 0,
      [`AN3${tag}`]: 1,
    });
    expect(
      perVehicle.summary.find((s) => s.id === 'repeatRepairs')?.value,
    ).toBe(1);
  });

  it('groups trucks by model key, filters every number and Completed repairs by it, and counts comebacks per model (spec 0051, AC-17 to AC-20)', async () => {
    // Isolated March 2022. "Isuzu"+"Forward FRR" and "Isuzu"+"Isuzu Forward FRR" are one model.
    const marDay = (day: number) =>
      new Date(`2022-03-${String(day).padStart(2, '0')}T04:00:00.000Z`);
    const mk = async (suffix: string, make: string | null, model: string) =>
      (
        await db.vehicle.create({
          data: { plateNumber: `MD${suffix}${tag}`, make, model },
        })
      ).id;
    const v1 = await mk('1', 'Isuzu', 'Forward FRR');
    const v2 = await mk('2', 'Isuzu', 'Isuzu Forward FRR');
    const v3 = await mk('3', 'Hino', '300');
    ids.vehicles.push(v1, v2, v3);
    const close = async (
      n: string,
      vehicleId: string,
      day: number,
      repeatOf?: string,
    ) => {
      const t = await db.repairTicket.create({
        data: {
          repairNumber: `MD-${n}-${tag}`,
          repairStatus: 'CLOSED',
          vehicleId,
          garageId: ids.garageB,
          odometer: 5000,
          createdAt: marDay(day),
          dueAt: marDay(day + 2),
          closedAt: marDay(day + 1),
          issues: {
            create: [
              {
                description: `MD ${n} ${tag}`,
                categoryId: ids.catElec,
                repeatOfIssueId: repeatOf,
              },
            ],
          },
        },
        include: { issues: true },
      });
      ids.tickets.push(t.id);
      return t.issues[0].id;
    };
    const first = await close('1', v1, 2);
    await close('2', v2, 6, first); // a comeback on the same model
    for (let i = 3; i <= 6; i++) await close(String(i), v3, 8 + i);
    const q = { from: '2022-03-01', to: '2022-03-31', garageId: ids.garageB };

    const detail = await analytics.number(
      'repeat',
      q,
      admin,
      viewerUserId,
      now,
    );
    expect(
      detail.models?.find((m) => m.key === 'isuzu forward frr'),
    ).toMatchObject({
      label: 'Isuzu Forward FRR',
      trucks: 2,
      sample: 2,
      count: 1,
      value: null, // 2 repairs: under analytics.min_repairs
    });
    expect(detail.models?.find((m) => m.key === 'hino 300')).toMatchObject({
      sample: 4,
      count: 0,
    });

    const only = await analytics.numbers(
      { ...q, model: 'Isuzu Forward FRR' },
      admin,
      viewerUserId,
      now,
    );
    expect(only.numbers.find((n) => n.key === 'closed')?.value).toBe(2);

    const choices = await analytics.choices(admin, viewerUserId);
    expect(choices.models.find((m) => m.id === 'isuzu forward frr')).toEqual({
      id: 'isuzu forward frr',
      name: 'Isuzu Forward FRR',
      trucks: 2,
    });

    const completed = await reports.preview(
      'completed-repairs',
      { ...q, model: 'isuzu forward frr' },
      admin,
      viewerUserId,
      now,
    );
    expect(completed.rows.map((r) => String(r.ticketId)).sort()).toEqual([
      `MD-1-${tag}`,
      `MD-2-${tag}`,
    ]);
  });

  it('enforces cost rules, row scope and choices leak prevention (AC-15)', async () => {
    const assignedOnlyNoCosts = abilityFor(
      viewerUserId,
      'analytics.view',
      'ticket.view',
    );

    const nums = await analytics.numbers(
      mayQuery,
      assignedOnlyNoCosts,
      viewerUserId,
      now,
    );
    expect(nums.numbers.map((n) => n.key)).not.toContain('spend');
    // Only T1 is assigned to viewerUserId in May 2022
    expect(nums.numbers.find((n) => n.key === 'closed')?.value).toBe(1);

    await expect(
      analytics.number(
        'spend',
        mayQuery,
        assignedOnlyNoCosts,
        viewerUserId,
        now,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // Garage B (unassigned) does not leak into garages[] or trucks[]
    const closedDetail = await analytics.number(
      'closed',
      mayQuery,
      assignedOnlyNoCosts,
      viewerUserId,
      now,
    );
    expect(closedDetail.garages.map((g) => g.id)).toEqual([ids.garageA]);
    expect(closedDetail.issueTypes.map((i) => i.id)).toEqual([ids.catBrakes]);
    expect(closedDetail.trucks.map((t) => t.plate)).toEqual([`AN1${tag}`]);

    // Choices: active garages/categories appear, plus inactiveVisibleGarage (assigned closed ticket),
    // but NEVER inactiveHiddenGarage or inactiveHiddenCat (unassigned closed ticket)!
    const choices = await analytics.choices(assignedOnlyNoCosts, viewerUserId);
    const garageIds = choices.garages.map((g) => g.id);
    const catIds = choices.issueTypes.map((c) => c.id);
    expect(garageIds).toContain(ids.garageA);
    expect(garageIds).toContain(ids.inactiveVisibleGarage);
    expect(garageIds).not.toContain(ids.inactiveHiddenGarage);
    expect(catIds).toContain(ids.catBrakes);
    expect(catIds).not.toContain(ids.inactiveHiddenCat);
  });

  it('matches /vrms/ai/outcomes when no garage or type filter is set and all tickets are readable (AC-16)', async () => {
    const aiDetail = await analytics.number(
      'ai',
      mayQuery,
      admin,
      viewerUserId,
      now,
    );
    const fromIso = new Date('2022-04-30T16:00:00.000Z').toISOString();
    const toInclusiveIso = new Date(
      new Date('2022-05-31T16:00:00.000Z').getTime() - 1,
    ).toISOString();
    const out = await outcomes.outcomes(
      { from: fromIso, to: toInclusiveIso },
      now,
    );

    expect(aiDetail.sample).toBe(5);
    expect(aiDetail.sample).toBe(out.headline.shown);
    expect(Math.round(aiDetail.value!)).toBe(out.headline.usedRate);
    expect(aiDetail.guides).toEqual(out.details.topFixes);
  });
});
