import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  OfferOutcome,
  OfferSource,
  OfferSurface,
  OutsourcedJobState,
  PrismaClient,
  RepairPriority,
  RepairStatus,
  TimeSource,
} from '@prisma/client';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { defaultKeys } from '../../auth/permissions/permissions.fake';
import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import { FakeEmbeddings } from '../ai/embedding.fake';
import { FakeFleet } from '../integrations/fleet/vmms-fleet.fake';
import { fakeNotifications } from '../notifications/notifications.fake';
import type { RepairStage } from '../vrms/is-late';
import { RepairsService } from '../vrms/repairs.service';
import { DashboardService } from './dashboard.service';
import type {
  PulseGarageSection,
  PulseGaragesSection,
} from './dashboard.types';

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('DashboardService against PostgreSQL (spec 0047)', () => {
  let db: PrismaClient;
  let settings: FakeSettings;
  let dashboard: DashboardService;
  let repairs: RepairsService;

  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  // Thursday 2026-12-10 14:00 Manila (06:00 UTC)
  const now = new Date('2026-12-10T06:00:00.000Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const hoursAhead = (h: number) => new Date(now.getTime() + h * 3_600_000);

  const users = {
    admin: randomUUID(),
    chiefAlpha: randomUUID(),
    techRunning: randomUUID(),
    techFree: randomUUID(),
    techBorrowed: randomUUID(),
    guideViewer: randomUUID(),
  };

  const garages = {
    alpha: '',
    beta: '',
  };

  const mechanics = {
    chiefAlpha: '',
    techRunning: '',
    techFree: '',
    techBorrowed: '',
  };

  const created = {
    tickets: [] as string[],
    referrals: [] as string[],
    vehicles: [] as string[],
    entries: [] as string[],
    categories: [] as string[],
    lookups: [] as string[],
  };

  function ability(
    userId: string,
    keys: Iterable<PermissionKey>,
    handledGarages: readonly string[] | null = null,
  ) {
    return buildAbility(userId, new Set(keys), handledGarages);
  }

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    settings = new FakeSettings();
    const prismaService = db as unknown as PrismaService;
    dashboard = new DashboardService(prismaService, settings);
    repairs = new RepairsService(
      prismaService,
      settings,
      new FakeEmbeddings() as never,
      new FakeFleet() as never,
      fakeNotifications() as never,
    );

    garages.alpha = (
      await db.garage.create({ data: { name: `DASH ALPHA ${tag}` } })
    ).id;
    garages.beta = (
      await db.garage.create({ data: { name: `DASH BETA ${tag}` } })
    ).id;

    for (const [idx, uid] of Object.values(users).entries()) {
      await db.vrmsPerson.create({
        data: {
          authUserId: uid,
          name: `Member-${idx} ${tag}`,
          email: `dash.${tag.toLowerCase()}.${idx}@welinc.test`,
          roles: ['MECHANIC'],
          temporaryRoles: [],
          isActive: true,
          deleted: false,
        },
      });
    }

    await db.personGarage.create({
      data: { authUserId: users.chiefAlpha, garageId: garages.alpha },
    });

    mechanics.chiefAlpha = (
      await db.mechanic.create({
        data: {
          authUserId: users.chiefAlpha,
          name: `Lead-Alpha ${tag}`,
          isActive: true,
          assignable: true,
          isLead: true,
          garageId: garages.alpha,
        },
      })
    ).id;
    mechanics.techRunning = (
      await db.mechanic.create({
        data: {
          authUserId: users.techRunning,
          name: `Tech-One ${tag}`,
          isActive: true,
          assignable: true,
          garageId: garages.alpha,
        },
      })
    ).id;
    mechanics.techFree = (
      await db.mechanic.create({
        data: {
          authUserId: users.techFree,
          name: `Tech-Two ${tag}`,
          isActive: true,
          assignable: true,
          garageId: garages.alpha,
        },
      })
    ).id;
    mechanics.techBorrowed = (
      await db.mechanic.create({
        data: {
          authUserId: users.techBorrowed,
          name: `Borrowed-Tech ${tag}`,
          isActive: true,
          assignable: true,
          garageId: garages.beta,
        },
      })
    ).id;

    const outsourceReason = await db.lookupValue.create({
      data: {
        list: 'outsource_reason',
        name: `Shop Reason ${tag}`,
        nameKey: `shop reason ${tag.toLowerCase()}`,
      },
    });
    created.lookups.push(outsourceReason.id);

    const category = await db.issueCategory.create({
      data: {
        name: `DashSys ${tag}`,
        nameKey: `dashsys ${tag.toLowerCase()}`,
        sortOrder: 90,
      },
    });
    created.categories.push(category.id);

    const makeVehicle = async (
      suffix: string,
      garageId: string,
      make = `Make-${tag}`,
      model = `Model-${tag}`,
    ) => {
      const v = await db.vehicle.create({
        data: {
          plateNumber: `D${tag}${suffix}`.slice(0, 20),
          make,
          model,
          garageId,
        },
      });
      created.vehicles.push(v.id);
      return v;
    };

    // Guide linked to Make-tag / Model-tag with 2 PICKED offers, plus a second with 1 PICKED offer
    const guideTop = await db.knowledgeEntry.create({
      data: {
        name: `Top Guide ${tag}`,
        nameKey: `top guide ${tag.toLowerCase()}`,
        categoryId: category.id,
        status: 'ACTIVE',
        version: 1,
        symptoms: 'Symptom',
        suggestedPriority: RepairPriority.HIGH,
        createdByEmail: 'sys@welinc.test',
        updatedByEmail: 'sys@welinc.test',
        truckModels: {
          create: [
            {
              makeKey: `make-${tag}`.toLowerCase(),
              modelKey: `model-${tag}`.toLowerCase(),
              label: `Make-${tag} Model-${tag}`,
            },
          ],
        },
      },
    });
    const guideSecond = await db.knowledgeEntry.create({
      data: {
        name: `Second Guide ${tag}`,
        nameKey: `second guide ${tag.toLowerCase()}`,
        categoryId: category.id,
        status: 'ACTIVE',
        version: 1,
        symptoms: 'Symptom',
        suggestedPriority: RepairPriority.MEDIUM,
        createdByEmail: 'sys@welinc.test',
        updatedByEmail: 'sys@welinc.test',
        truckModels: {
          create: [
            {
              makeKey: `make-${tag}`.toLowerCase(),
              modelKey: `model-${tag}`.toLowerCase(),
              label: `Make-${tag} Model-${tag}`,
            },
          ],
        },
      },
    });
    created.entries.push(guideTop.id, guideSecond.id);

    // 1. Alpha: OPEN ticket moved from Beta, dueAt null (tests nullable dueAt in stage=waiting + movedFrom text)
    const vOpen = await makeVehicle('01', garages.alpha);
    const tOpen = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-01`,
        vehicleId: vOpen.id,
        garageId: garages.alpha,
        repairStatus: RepairStatus.OPEN,
        odometer: 1000,
        createdAt: hoursAgo(3),
        statusChangedAt: hoursAgo(3),
        dueAt: null,
        issues: { create: [{ description: `[Brakes] Air leak: Front line` }] },
      },
    });
    created.tickets.push(tOpen.id);
    await db.auditLog.create({
      data: {
        repairTicketId: tOpen.id,
        action: 'GARAGE_CHANGE',
        changes: [
          {
            field: 'garage',
            before: `DASH BETA ${tag}`,
            after: `DASH ALPHA ${tag}`,
          },
        ],
        note: 'Closer bay',
        createdAt: hoursAgo(2),
      },
    });

    // 2. Alpha: ASSIGNED ticket on techRunning, not late (4 steps)
    const vAssigned = await makeVehicle('02', garages.alpha);
    const tAssigned = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-02`,
        vehicleId: vAssigned.id,
        garageId: garages.alpha,
        repairStatus: RepairStatus.ASSIGNED,
        odometer: 2000,
        createdAt: hoursAgo(5),
        statusChangedAt: hoursAgo(4),
        dueAt: hoursAhead(12),
        assignments: { create: [{ mechanicId: mechanics.techRunning }] },
        issues: {
          create: [
            {
              description: `[Engine] Belt noise: Squeal`,
              steps: {
                create: [
                  { position: 1, text: 'Step 1' },
                  { position: 2, text: 'Step 2' },
                  { position: 3, text: 'Step 3' },
                  { position: 4, text: 'Step 4' },
                ],
              },
            },
          ],
        },
      },
    });
    created.tickets.push(tAssigned.id);

    // 3. Alpha: IN_PROGRESS ticket on techRunning with a RUNNING clock (1 of 2 steps done)
    const vRunning = await makeVehicle('03', garages.alpha);
    const tRunning = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-03`,
        vehicleId: vRunning.id,
        garageId: garages.alpha,
        repairStatus: RepairStatus.IN_PROGRESS,
        odometer: 3000,
        createdAt: hoursAgo(6),
        statusChangedAt: hoursAgo(2),
        workStartedAt: hoursAgo(2),
        dueAt: hoursAhead(10),
        assignments: { create: [{ mechanicId: mechanics.techRunning }] },
        issues: {
          create: [
            {
              description: `[Brakes] Worn pads: Replace front pads`,
              steps: {
                create: [
                  { position: 1, text: 'Chock wheels', checkedAt: hoursAgo(1) },
                  { position: 2, text: 'Fit new pads', checkedAt: null },
                ],
              },
            },
          ],
          },
      },
      include: { issues: true },
    });
    created.tickets.push(tRunning.id);

    // Running clock: started 90 min ago today (Thursday Manila); plus an ended 60 min entry yesterday (Wednesday Manila)
    await db.timeEntry.createMany({
      data: [
        {
          id: randomUUID(),
          repairTicketId: tRunning.id,
          mechanicId: mechanics.techRunning,
          startedAt: new Date(now.getTime() - 90 * 60_000),
          endedAt: null,
          capAt: hoursAhead(5),
          startSource: TimeSource.WEB,
        },
        {
          id: randomUUID(),
          repairTicketId: tRunning.id,
          mechanicId: mechanics.techRunning,
          startedAt: hoursAgo(25),
          endedAt: hoursAgo(24),
          capAt: hoursAgo(20),
          startSource: TimeSource.PHONE,
          endSource: TimeSource.PHONE,
        },
      ],
    });

    // 4. Alpha: IN_PROGRESS sent-back ticket on techRunning + techBorrowed, LATE (dueAt in past)
    const vSentBack = await makeVehicle('04', garages.alpha);
    const tSentBack = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-04`,
        vehicleId: vSentBack.id,
        garageId: garages.alpha,
        repairStatus: RepairStatus.IN_PROGRESS,
        odometer: 4000,
        createdAt: hoursAgo(20),
        statusChangedAt: hoursAgo(4),
        sentBackAt: hoursAgo(4),
        dueAt: hoursAgo(1),
        assignments: {
          create: [
            { mechanicId: mechanics.techRunning },
            { mechanicId: mechanics.techBorrowed },
          ],
        },
        issues: { create: [{ description: `[Cooling] Leak: Clamp loose` }] },
      },
      include: { issues: true },
    });
    created.tickets.push(tSentBack.id);
    await db.auditLog.create({
      data: {
        repairTicketId: tSentBack.id,
        action: 'STATUS_CHANGE',
        changes: [
          {
            field: 'repairStatus',
            before: 'FOR_VERIFICATION',
            after: 'IN_PROGRESS',
          },
        ],
        note: 'Tighten upper hose clamp',
        actorName: `Lead-Alpha ${tag}`,
        createdAt: hoursAgo(4),
      },
    });

    // Record PICKED offers so guideTop has 2 uses and guideSecond has 1 use
    await db.knowledgeOffer.createMany({
      data: [
        {
          repairIssueId: tRunning.issues[0].id,
          entryId: guideTop.id,
          source: OfferSource.WORD_SEARCH,
          surface: OfferSurface.TICKET_PANEL,
          rank: 1,
          outcome: OfferOutcome.PICKED,
        },
        {
          repairIssueId: tSentBack.issues[0].id,
          entryId: guideTop.id,
          source: OfferSource.WORD_SEARCH,
          surface: OfferSurface.TICKET_PANEL,
          rank: 1,
          outcome: OfferOutcome.PICKED,
        },
        {
          repairIssueId: tRunning.issues[0].id,
          entryId: guideSecond.id,
          source: OfferSource.WORD_SEARCH,
          surface: OfferSurface.TICKET_PANEL,
          rank: 2,
          outcome: OfferOutcome.PICKED,
        },
      ],
    });

    // 5. Alpha: ON_HOLD ticket on techBorrowed, not late
    const vOnHold = await makeVehicle('05', garages.alpha);
    const tOnHold = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-05`,
        vehicleId: vOnHold.id,
        garageId: garages.alpha,
        repairStatus: RepairStatus.ON_HOLD,
        odometer: 5000,
        createdAt: hoursAgo(10),
        statusChangedAt: hoursAgo(3),
        dueAt: hoursAhead(24),
        assignments: { create: [{ mechanicId: mechanics.techBorrowed }] },
        issues: { create: [{ description: `[Suspension] Spring: Waiting part` }] },
      },
    });
    created.tickets.push(tOnHold.id);

    // 6. Alpha: FOR_VERIFICATION waiting 2 h (under 24 h: visible to Chief, filtered out for Admin Need you)
    const vSignoffRecent = await makeVehicle('06', garages.alpha);
    const tSignoffRecent = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-06`,
        vehicleId: vSignoffRecent.id,
        garageId: garages.alpha,
        repairStatus: RepairStatus.FOR_VERIFICATION,
        odometer: 6000,
        createdAt: hoursAgo(8),
        statusChangedAt: hoursAgo(2),
        dueAt: hoursAhead(20),
        assignments: { create: [{ mechanicId: mechanics.techRunning }] },
        issues: { create: [{ description: `[Electrical] Lamp: Replaced bulb` }] },
      },
    });
    created.tickets.push(tSignoffRecent.id);

    // 7. Alpha: FOR_VERIFICATION waiting 30 h (>= 24 h: visible to BOTH Admin and Chief Need you)
    const vSignoffOld = await makeVehicle('07', garages.alpha);
    const tSignoffOld = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-07`,
        vehicleId: vSignoffOld.id,
        garageId: garages.alpha,
        repairStatus: RepairStatus.FOR_VERIFICATION,
        odometer: 7000,
        createdAt: hoursAgo(40),
        statusChangedAt: hoursAgo(30),
        dueAt: hoursAhead(10),
        assignments: { create: [{ mechanicId: mechanics.techBorrowed }] },
        issues: { create: [{ description: `[Brakes] Valve: Replaced valve` }] },
      },
    });
    created.tickets.push(tSignoffOld.id);

    // 8. Alpha: ticket BOTH late at the shop (AT_SHOP past expectedAt) AND FOR_VERIFICATION (AC-13 one row: late)
    const vLateAndSignoff = await makeVehicle('08', garages.alpha);
    const tLateAndSignoff = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-08`,
        vehicleId: vLateAndSignoff.id,
        garageId: garages.alpha,
        repairStatus: RepairStatus.FOR_VERIFICATION,
        odometer: 8000,
        createdAt: hoursAgo(72),
        statusChangedAt: hoursAgo(36),
        dueAt: hoursAhead(5),
        assignments: { create: [{ mechanicId: mechanics.techBorrowed }] },
        outsourcedJobs: {
          create: [
            {
              sequence: 1,
              vmmsProviderId: randomUUID(),
              shopName: `Shop ${tag}`,
              reasonId: outsourceReason.id,
              reasonName: outsourceReason.name,
              freeMechanicsAtSend: 0,
              workRequested: 'Machine drum',
              sentAt: hoursAgo(70),
              expectedAt: hoursAgo(12),
              state: OutsourcedJobState.AT_SHOP,
              sentByUserId: users.admin,
              sentByName: `Member-0 ${tag}`,
            },
          ],
        },
      },
    });
    created.tickets.push(tLateAndSignoff.id);

    // 9. Alpha: OUTSOURCED not late
    const vOutsourced = await makeVehicle('09', garages.alpha);
    const tOutsourced = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-09`,
        vehicleId: vOutsourced.id,
        garageId: garages.alpha,
        repairStatus: RepairStatus.OUTSOURCED,
        odometer: 9000,
        createdAt: hoursAgo(12),
        statusChangedAt: hoursAgo(10),
        dueAt: hoursAhead(36),
        outsourcedJobs: {
          create: [
            {
              sequence: 1,
              vmmsProviderId: randomUUID(),
              shopName: `Shop ${tag}`,
              reasonId: outsourceReason.id,
              reasonName: outsourceReason.name,
              freeMechanicsAtSend: 0,
              workRequested: 'Injector calibration',
              sentAt: hoursAgo(10),
              expectedAt: hoursAhead(36),
              state: OutsourcedJobState.AT_SHOP,
              sentByUserId: users.admin,
              sentByName: `Member-0 ${tag}`,
            },
          ],
        },
      },
    });
    created.tickets.push(tOutsourced.id);

    // 10. Beta: PENDING_APPROVAL with AWAITING_APPROVAL shop quote (money only for ticket.outsource.approve)
    const vShopQuote = await makeVehicle('10', garages.beta);
    const tShopQuote = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-10`,
        vehicleId: vShopQuote.id,
        garageId: garages.beta,
        repairStatus: RepairStatus.PENDING_APPROVAL,
        odometer: 10000,
        createdAt: hoursAgo(48),
        statusChangedAt: hoursAgo(6),
        outsourcedJobs: {
          create: [
            {
              sequence: 1,
              vmmsProviderId: randomUUID(),
              shopName: `Shop ${tag}`,
              reasonId: outsourceReason.id,
              reasonName: outsourceReason.name,
              freeMechanicsAtSend: 0,
              workRequested: 'Gearbox rebuild',
              sentAt: hoursAgo(46),
              expectedAt: hoursAgo(10),
              returnedAt: hoursAgo(7),
              finalCost: 12750,
              state: OutsourcedJobState.AWAITING_APPROVAL,
              sentByUserId: users.chiefAlpha,
              sentByName: `Lead-Alpha ${tag}`,
              closedByUserId: users.chiefAlpha,
              closedByName: `Lead-Alpha ${tag}`,
              closeSubmittedAt: hoursAgo(6),
            },
          ],
        },
      },
    });
    created.tickets.push(tShopQuote.id);

    // 11. Alpha: CLOSED ticket verified today for techRunning (counts in chart finished + myWork signedOff)
    const vClosed = await makeVehicle('11', garages.alpha);
    const tClosed = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-11`,
        vehicleId: vClosed.id,
        garageId: garages.alpha,
        repairStatus: RepairStatus.CLOSED,
        odometer: 11000,
        createdAt: hoursAgo(15),
        statusChangedAt: hoursAgo(1),
        closedAt: hoursAgo(1),
        verifiedAt: hoursAgo(1),
        verifiedByUserId: users.chiefAlpha,
        verifiedByName: `Lead-Alpha ${tag}`,
        assignments: { create: [{ mechanicId: mechanics.techRunning }] },
        issues: { create: [{ description: `[Brakes] Bleed: Done` }] },
      },
    });
    created.tickets.push(tClosed.id);
  }, 60_000);

  afterAll(async () => {
    if (db) {
      if (created.tickets.length > 0) {
        await db.$executeRawUnsafe(
          'ALTER TABLE audit_logs DISABLE TRIGGER USER',
        );
        try {
          await db.$executeRaw`DELETE FROM audit_logs WHERE repair_ticket_id = ANY(${created.tickets}::uuid[])`;
        } finally {
          await db.$executeRawUnsafe(
            'ALTER TABLE audit_logs ENABLE TRIGGER USER',
          );
        }
        await db.timeEntry.deleteMany({
          where: { repairTicketId: { in: created.tickets } },
        });
        await db.outsourcedJob.deleteMany({
          where: { repairTicketId: { in: created.tickets } },
        });
        await db.ticketAssignment.deleteMany({
          where: { repairTicketId: { in: created.tickets } },
        });
        await db.repairTicket.deleteMany({
          where: { id: { in: created.tickets } },
        });
      }
      if (created.referrals.length > 0) {
        await db.referral.deleteMany({
          where: { id: { in: created.referrals } },
        });
      }
      if (created.entries.length > 0) {
        await db.knowledgeEntry.deleteMany({
          where: { id: { in: created.entries } },
        });
      }
      if (created.categories.length > 0) {
        await db.issueCategory.deleteMany({
          where: { id: { in: created.categories } },
        });
      }
      if (created.vehicles.length > 0) {
        await db.vehicle.deleteMany({
          where: { id: { in: created.vehicles } },
        });
      }
      if (created.lookups.length > 0) {
        await db.lookupValue.deleteMany({
          where: { id: { in: created.lookups } },
        });
      }
      const userList = Object.values(users);
      await db.personGarage.deleteMany({
        where: { authUserId: { in: userList } },
      });
      await db.mechanic.deleteMany({
        where: { authUserId: { in: userList } },
      });
      await db.vrmsPerson.deleteMany({
        where: { authUserId: { in: userList } },
      });
      await db.garage.deleteMany({
        where: { id: { in: [garages.alpha, garages.beta].filter(Boolean) } },
      });
      await db.$disconnect();
    }
  });

  it('builds Admin All garages with per-garage pulse, 24 h signoff threshold, shop quote money, one row for late+signoff, and chart', async () => {
    const adminAbility = ability(users.admin, defaultKeys(['ADMIN']), null);
    const res = await dashboard.getDashboard(
      users.admin,
      adminAbility,
      undefined,
      now,
    );

    expect(res.generatedAt).toBe(now.toISOString());
    expect(res.garage).toBeNull();
    expect(res.sections.team).toBeUndefined();
    expect(res.sections.myWork).toBeUndefined();

    const pulse = res.sections.pulse as PulseGaragesSection;
    expect(pulse.mode).toBe('garages');
    const alphaBar = pulse.garages.find((g) => g.id === garages.alpha)!;
    expect(alphaBar).toBeDefined();
    // Alpha home roster: chiefAlpha (free), techRunning (busy), techFree (free) => 2 of 3 free
    expect(alphaBar.size).toBe(3);
    expect(alphaBar.free).toBe(2);
    // Alpha open non-pending tickets (9 total):
    // late: tSentBack (dueAt past) + tLateAndSignoff (AT_SHOP expectedAt past) = 2
    // waiting: tOpen (OPEN, dueAt null) + tAssigned (ASSIGNED) = 2
    // working: tRunning (IN_PROGRESS) + tOnHold (ON_HOLD) + tOutsourced (OUTSOURCED) = 3
    // signoff: tSignoffRecent + tSignoffOld = 2
    expect(alphaBar.parts).toEqual({
      late: 2,
      waiting: 2,
      working: 3,
      signoff: 2,
    });
    expect(alphaBar.oldestSignoffAt).toBe(hoursAgo(30).toISOString());

    const needYou = res.sections.needYou!;
    expect('error' in needYou).toBe(false);
    if (!('error' in needYou)) {
      const ourRows = needYou.rows.filter((r) =>
        r.plate.startsWith(`D${tag}`),
      );
      // tSignoffRecent (2 h < 24 h) is excluded for garages.all; tSignoffOld (30 h) is included
      expect(
        ourRows.find((r) => r.plate === `D${tag}06`),
      ).toBeUndefined();
      expect(ourRows.find((r) => r.plate === `D${tag}07`)).toMatchObject({
        kind: 'signoff',
        text: `Borrowed-Tech finished, waiting for sign off`,
      });
      // tLateAndSignoff is BOTH late at shop and FOR_VERIFICATION >= 24 h => ONE row with kind 'late' (AC-13)
      const dualRows = ourRows.filter((r) => r.plate === `D${tag}08`);
      expect(dualRows).toHaveLength(1);
      expect(dualRows[0]).toMatchObject({
        kind: 'late',
        text: 'Late, no word from the shop',
      });
      // Shop quote with peso amount for ticket.outsource.approve holder
      expect(ourRows.find((r) => r.plate === `D${tag}10`)).toMatchObject({
        kind: 'shopQuote',
        text: 'Shop quote ₱12,750.00 to approve',
      });
      // Moved from Beta text on tOpen
      expect(ourRows.find((r) => r.plate === `D${tag}01`)).toMatchObject({
        kind: 'noMechanic',
        text: `Moved here from DASH BETA ${tag}, no mechanic`,
      });
    }

    const chart = res.sections.chart!;
    expect('error' in chart).toBe(false);
    if (!('error' in chart)) {
      expect(chart.days).toHaveLength(14);
      const todayRow = chart.days[13];
      expect(todayRow.day).toBe('2026-12-10');
      expect(todayRow.finished).toBeGreaterThanOrEqual(1);
    }
  });

  it('builds Chief single-garage default with team (borrowed mechanic + mechanicId) and every signoff without money', async () => {
    const chiefAbility = ability(
      users.chiefAlpha,
      defaultKeys(['CHIEF_MECHANIC']),
      [garages.alpha],
    );
    const res = await dashboard.getDashboard(
      users.chiefAlpha,
      chiefAbility,
      undefined,
      now,
    );

    expect(res.garage).toEqual({
      id: garages.alpha,
      name: `DASH ALPHA ${tag}`,
    });
    expect(res.sections.myWork).toBeUndefined();

    const pulse = res.sections.pulse as PulseGarageSection;
    expect(pulse).toEqual({
      mode: 'garage',
      total: 9,
      late: 2,
      parts: {
        noMechanic: 1,
        notStarted: 1,
        inRepair: 2,
        onHold: 1,
        signoff: 3,
        outside: 1,
      },
      yours: ['noMechanic', 'signoff'],
    });

    const team = res.sections.team!;
    expect('error' in team).toBe(false);
    if (!('error' in team)) {
      // Order: 'on' (Tech-One), 'trucks' (Borrowed-Tech), 'free' (Lead-Alpha "you", Tech-Two)
      expect(team.people.map((p) => [p.mechanicId, p.state, p.fromGarage, p.you])).toEqual([
        [mechanics.techRunning, 'on', null, false],
        [mechanics.techBorrowed, 'trucks', `DASH BETA ${tag}`, false],
        [mechanics.chiefAlpha, 'free', null, true],
        [mechanics.techFree, 'free', null, false],
      ]);
      expect(team.people[0]).toMatchObject({
        userId: users.techRunning,
        mechanicId: mechanics.techRunning,
        onPlate: `D${tag}03`,
        trucks: 3,
        more: 2,
      });
    }

    const needYou = res.sections.needYou!;
    expect('error' in needYou).toBe(false);
    if (!('error' in needYou)) {
      // Chief sees the 2 h signoff immediately ("ready to sign off") and never sees Beta's shop quote or money
      expect(
        needYou.rows.find((r) => r.plate === `D${tag}06`),
      ).toMatchObject({
        kind: 'signoff',
        text: 'Tech-One finished, ready to sign off',
      });
      expect(
        needYou.rows.some(
          (r) => r.kind === 'shopQuote' || r.text.includes('₱'),
        ),
      ).toBe(false);
    }
  });

  it('refuses Chief requesting another garage with 403 OTHER_GARAGE (AC-2)', async () => {
    const chiefAbility = ability(
      users.chiefAlpha,
      defaultKeys(['CHIEF_MECHANIC']),
      [garages.alpha],
    );
    await expect(
      dashboard.getDashboard(users.chiefAlpha, chiefAbility, garages.beta, now),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      dashboard.getDashboard(users.chiefAlpha, chiefAbility, garages.beta, now),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'OTHER_GARAGE' }),
    });
  });

  it('builds Mechanic myWork with running clock, sent-back reason, week hours, guides by model and appUrl', async () => {
    const mechAbility = ability(users.techRunning, defaultKeys(['MECHANIC']));
    const res = await dashboard.getDashboard(
      users.techRunning,
      mechAbility,
      undefined,
      now,
    );

    expect(res.garage).toBeNull();
    expect(Object.keys(res.sections)).toEqual(['myWork']);

    const myWork = res.sections.myWork!;
    expect('error' in myWork).toBe(false);
    if (!('error' in myWork)) {
      expect(myWork.onNow).toMatchObject({
        plate: `D${tag}03`,
        running: true,
        stepsDone: 1,
        stepsTotal: 2,
      });
      expect(myWork.onNow?.entryId).toEqual(expect.any(String));
      expect(myWork.onNow?.startedAt).toBe(
        new Date(now.getTime() - 90 * 60_000).toISOString(),
      );

      // Other open trucks: sentBack first (with Chief's reason), then notStarted (4 steps)
      expect(myWork.otherTrucks.open.map((t) => [t.plate, t.group])).toEqual([
        [`D${tag}04`, 'sentBack'],
        [`D${tag}02`, 'notStarted'],
      ]);
      expect(myWork.otherTrucks.open[0].sentBackReason).toBe(
        'Tighten upper hose clamp',
      );
      expect(myWork.otherTrucks.open[1].stepsTotal).toBe(4);

      expect(myWork.otherTrucks.withChief.map((t) => t.plate)).toEqual([
        `D${tag}06`,
      ]);
      expect(myWork.otherTrucks.signedOff.map((t) => t.plate)).toEqual([
        `D${tag}11`,
      ]);
      expect(myWork.otherTrucks.signedOffMore).toBe(0);
      expect(myWork.otherTrucks.monthCount).toBe(1);

      // Week hours: 60 min Wednesday + 90 min running clock Thursday = 150 min across 6 Mon..Sat days
      expect(myWork.week.totalMinutes).toBe(150);
      expect(myWork.week.days).toHaveLength(6);
      expect(
        myWork.week.days.find((d) => d.day === '2026-12-09')?.minutes,
      ).toBe(60);
      expect(
        myWork.week.days.find((d) => d.day === '2026-12-10')?.minutes,
      ).toBe(90);

      // Guides ordered by PICKED count desc (guideTop: 2, guideSecond: 1), linked to onNow's plate
      expect(myWork.guides).toEqual([
        {
          id: created.entries[0],
          name: `Top Guide ${tag}`,
          plate: `D${tag}03`,
          used: 2,
        },
        {
          id: created.entries[1],
          name: `Second Guide ${tag}`,
          plate: `D${tag}03`,
          used: 1,
        },
      ]);

      expect(myWork.appUrl).toBe(
        'https://github.com/Capstone-WeLinc/welinc-mobile-vrms_vmms/releases/latest/download/welinc-fleet.apk',
      );
    }

    // Empty dashboard.phone_app_url hides the card (appUrl: null, AC-23)
    settings.set('dashboard.phone_app_url', '');
    const hidden = await dashboard.getDashboard(
      users.techRunning,
      mechAbility,
      undefined,
      now,
    );
    if (hidden.sections.myWork && !('error' in hidden.sections.myWork)) {
      expect(hidden.sections.myWork.appUrl).toBeNull();
    }
    settings.set(
      'dashboard.phone_app_url',
      'https://github.com/Capstone-WeLinc/welinc-mobile-vrms_vmms/releases/latest/download/welinc-fleet.apk',
    );
  });

  it('answers empty sections {} for a custom role with only knowledge.view (AC-6)', async () => {
    const viewerAbility = ability(users.guideViewer, ['knowledge.view']);
    const res = await dashboard.getDashboard(
      users.guideViewer,
      viewerAbility,
      undefined,
      now,
    );
    expect(res).toEqual({
      generatedAt: now.toISOString(),
      garage: null,
      sections: {},
    });
  });

  it('agrees on every Admin and Chief pulse part count with GET /vrms/repairs filters for the same garage', async () => {
    const adminAbility = ability(users.admin, defaultKeys(['ADMIN']), null);
    const chiefAbility = ability(
      users.chiefAlpha,
      defaultKeys(['CHIEF_MECHANIC']),
      [garages.alpha],
    );

    const [adminDash, chiefDash] = await Promise.all([
      dashboard.getDashboard(users.admin, adminAbility, undefined, now),
      dashboard.getDashboard(
        users.chiefAlpha,
        chiefAbility,
        garages.alpha,
        now,
      ),
    ]);

    const adminBar = (adminDash.sections.pulse as PulseGaragesSection).garages.find(
      (g) => g.id === garages.alpha,
    )!;
    const chiefPulse = chiefDash.sections.pulse as PulseGarageSection;

    const listTotal = async (opts: {
      overdue?: boolean;
      stage?: RepairStage;
      status?: RepairStatus;
    }) =>
      (
        await repairs.findAll(
          { garageId: garages.alpha, ...opts },
          adminAbility,
          users.admin,
          now,
        )
      ).total;

    // Late count matches overdue=1
    expect(await listTotal({ overdue: true })).toBe(adminBar.parts.late);
    expect(await listTotal({ overdue: true })).toBe(chiefPulse.late);

    // Admin pulse non-late stages (waiting includes nullable dueAt ticket tOpen)
    expect(await listTotal({ stage: 'waiting' })).toBe(adminBar.parts.waiting);
    expect(await listTotal({ stage: 'working' })).toBe(adminBar.parts.working);
    expect(await listTotal({ stage: 'signoff' })).toBe(adminBar.parts.signoff);

    // Chief pulse status stages (late included)
    expect(await listTotal({ stage: 'noMechanic' })).toBe(
      chiefPulse.parts.noMechanic,
    );
    expect(await listTotal({ stage: 'notStarted' })).toBe(
      chiefPulse.parts.notStarted,
    );
    expect(await listTotal({ stage: 'inRepair' })).toBe(
      chiefPulse.parts.inRepair,
    );
    expect(await listTotal({ stage: 'onHold' })).toBe(chiefPulse.parts.onHold);
    expect(await listTotal({ stage: 'outside' })).toBe(
      chiefPulse.parts.outside,
    );
    expect(await listTotal({ status: RepairStatus.FOR_VERIFICATION })).toBe(
      chiefPulse.parts.signoff,
    );
  });
});
