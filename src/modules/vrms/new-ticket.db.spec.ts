import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  KnowledgeEntryStatus,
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
import type { UpcomingTripsService } from '../integrations/bms/upcoming-trips.service';
import { FakeFleet } from '../integrations/fleet/vmms-fleet.fake';
import { fakeNotifications } from '../notifications/notifications.fake';
import { ConfigService } from './config/config.service';
import type { CreateRepairDto } from './dto/create-repair.dto';
import { computeDueAt, dueSettings } from './due-dates';
import { NewTicketService } from './new-ticket.service';
import { RepairsService } from './repairs.service';
import { TicketEditsService } from './ticket-edits.service';
import { seedMechanicHomeGarages } from '../../../prisma/seeds/person-garages.seed';
import { ensureRecurringStory } from '../../../prisma/seeds/slice2.seed';

// Spec 0048: PostgreSQL integration tests for Tasks 5-8. Needs AI_JOBS_DB_URL (throwaway DB).
// Note: audit_logs is append-only; rows created through RepairsService.create / TicketEditsService
// are left untouched and uniquely tagged per run.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('New ticket backend against PostgreSQL (spec 0048)', () => {
  let db: PrismaClient;
  let settings: FakeSettings;
  let repairs: RepairsService;
  let edits: TicketEditsService;
  let configService: ConfigService;
  let newTicket: NewTicketService;
  let forVehicleMock: jest.Mock;

  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  // Fixed reference instant for read queries (summary, assignees, trips)
  const refNow = new Date('2026-12-10T06:00:00.000Z');
  const daysAgo = (d: number) => new Date(refNow.getTime() - d * 86_400_000);

  const ids = {
    marikina: '',
    staRosa: '',
    driver: '',
    catBrakes: '',
    catEngine: '',
    catCooling: '',
    guideBrakeActive: '',
    guideEngineActive: '',
    guideInactive: '',
    guideDraft: '',
    truckMain: '',
    truckSibling: '',
    truckOtherModel: '',
    truckOpen: '',
    truckStaRosa: '',
    truckUnlinked: '',
    truckCreateAuto: '',
    truckCreateManual: '',
    mechAvailBest: '',
    mechAvailOther: '',
    mechBusy: '',
    mechNotAssignable: '',
    mechStaRosa: '',
  };

  const adminUser = {
    sub: randomUUID(),
    email: `admin.${tag.toLowerCase()}@welinc.test`,
    name: `Admin ${tag}`,
    roles: [{ role: 'ADMIN', system: 'VRMS' }],
    system: 'VRMS',
  } as const;

  const chiefUser = {
    sub: randomUUID(),
    email: `chief.${tag.toLowerCase()}@welinc.test`,
    name: `Chief ${tag}`,
    roles: [{ role: 'CHIEF_MECHANIC', system: 'VRMS' }],
    system: 'VRMS',
  } as const;

  const ability = (
    userId: string,
    keys: Iterable<PermissionKey>,
    garages: readonly string[] | null = null,
  ) => buildAbility(userId, new Set(keys), garages);

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    settings = new FakeSettings();
    const prismaService = db as unknown as PrismaService;
    const embeddings = new FakeEmbeddings().asService();
    const fleet = new FakeFleet().asClient();
    const notifications = fakeNotifications();

    repairs = new RepairsService(
      prismaService,
      settings,
      embeddings,
      fleet,
      notifications,
    );
    edits = new TicketEditsService(
      prismaService,
      repairs,
      settings,
      embeddings,
      notifications,
    );
    configService = new ConfigService(prismaService, settings);
    forVehicleMock = jest
      .fn()
      .mockResolvedValue({ available: true, items: [] });
    newTicket = new NewTicketService(prismaService, settings, {
      forVehicle: forVehicleMock,
    } as unknown as UpcomingTripsService);

    ids.marikina = (
      await db.garage.create({ data: { name: `NT-Marikina-${tag}` } })
    ).id;
    ids.staRosa = (
      await db.garage.create({ data: { name: `NT-StaRosa-${tag}` } })
    ).id;

    ids.driver = (
      await db.driver.create({
        data: {
          name: `Driver ${tag}`,
          licenseNumber: `N${tag.slice(0, 2)}-26-${Math.floor(100000 + Math.random() * 899999)}`,
        },
      })
    ).id;

    ids.catBrakes = (
      await db.issueCategory.create({
        data: {
          name: `NT-Brakes-${tag}`,
          nameKey: `nt-brakes-${tag.toLowerCase()}`,
          fixHours: 6,
          sortOrder: 1,
        },
      })
    ).id;
    ids.catEngine = (
      await db.issueCategory.create({
        data: {
          name: `NT-Engine-${tag}`,
          nameKey: `nt-engine-${tag.toLowerCase()}`,
          fixHours: 48,
          sortOrder: 2,
        },
      })
    ).id;
    ids.catCooling = (
      await db.issueCategory.create({
        data: {
          name: `NT-Cooling-${tag}`,
          nameKey: `nt-cooling-${tag.toLowerCase()}`,
          fixHours: 8,
          sortOrder: 3,
        },
      })
    ).id;

    ids.guideBrakeActive = (
      await db.knowledgeEntry.create({
        data: {
          name: `NT Brake Caliper ${tag}`,
          nameKey: `nt brake caliper ${tag.toLowerCase()}`,
          categoryId: ids.catBrakes,
          status: KnowledgeEntryStatus.ACTIVE,
          version: 1,
          symptoms: 'Squealing brakes',
          suggestedPriority: RepairPriority.HIGH,
          estimatedHours: 4,
          createdByEmail: adminUser.email,
          updatedByEmail: adminUser.email,
        },
      })
    ).id;
    ids.guideEngineActive = (
      await db.knowledgeEntry.create({
        data: {
          name: `NT Injector Clean ${tag}`,
          nameKey: `nt injector clean ${tag.toLowerCase()}`,
          categoryId: ids.catEngine,
          status: KnowledgeEntryStatus.ACTIVE,
          version: 1,
          symptoms: 'Rough idle',
          suggestedPriority: RepairPriority.MEDIUM,
          estimatedHours: 36,
          createdByEmail: adminUser.email,
          updatedByEmail: adminUser.email,
        },
      })
    ).id;
    ids.guideInactive = (
      await db.knowledgeEntry.create({
        data: {
          name: `NT Retired Guide ${tag}`,
          nameKey: `nt retired guide ${tag.toLowerCase()}`,
          categoryId: ids.catBrakes,
          status: KnowledgeEntryStatus.INACTIVE,
          version: 1,
          symptoms: 'Old',
          suggestedPriority: RepairPriority.LOW,
          createdByEmail: adminUser.email,
          updatedByEmail: adminUser.email,
        },
      })
    ).id;
    ids.guideDraft = (
      await db.knowledgeEntry.create({
        data: {
          name: `NT Draft Guide ${tag}`,
          nameKey: `nt draft guide ${tag.toLowerCase()}`,
          categoryId: ids.catBrakes,
          status: KnowledgeEntryStatus.DRAFT,
          symptoms: 'Draft',
          suggestedPriority: RepairPriority.LOW,
          createdByEmail: adminUser.email,
          updatedByEmail: adminUser.email,
        },
      })
    ).id;

    const makeTruck = (
      suffix: string,
      opts: {
        garageId: string;
        make?: string;
        model?: string;
        odometer?: number;
        linked?: boolean;
      },
    ) =>
      db.vehicle.create({
        data: {
          plateNumber: `NT${tag}${suffix}`.slice(0, 20),
          make: opts.make ?? `Make${tag}`,
          model: opts.model ?? `ModelA-${tag}`,
          odometer: opts.odometer ?? 10000,
          garageId: opts.garageId,
          vmmsVehicleId: opts.linked === false ? null : randomUUID(),
        },
      });

    ids.truckMain = (
      await makeTruck('01', { garageId: ids.marikina, odometer: 12000 })
    ).id;
    ids.truckSibling = (
      await makeTruck('02', { garageId: ids.marikina, odometer: 20000 })
    ).id;
    ids.truckOtherModel = (
      await makeTruck('03', {
        garageId: ids.marikina,
        model: `ModelB-${tag}`,
      })
    ).id;
    ids.truckOpen = (
      await makeTruck('04', { garageId: ids.marikina, odometer: 15000 })
    ).id;
    ids.truckStaRosa = (
      await makeTruck('05', { garageId: ids.staRosa, odometer: 5000 })
    ).id;
    ids.truckUnlinked = (
      await makeTruck('06', { garageId: ids.marikina, linked: false })
    ).id;
    ids.truckCreateAuto = (
      await makeTruck('07', {
        garageId: ids.marikina,
        model: `ModelCreate-${tag}`,
        odometer: 8000,
      })
    ).id;
    ids.truckCreateManual = (
      await makeTruck('08', {
        garageId: ids.marikina,
        model: `ModelCreate-${tag}`,
        odometer: 8000,
      })
    ).id;

    const makeMech = (name: string, garageId: string, assignable = true) =>
      db.mechanic.create({
        data: {
          authUserId: randomUUID(),
          name,
          isActive: true,
          assignable,
          garageId,
        },
      });

    ids.mechAvailBest = (await makeMech(`Tech Alpha ${tag}`, ids.marikina)).id;
    ids.mechAvailOther = (await makeMech(`Tech Beta ${tag}`, ids.marikina)).id;
    ids.mechBusy = (await makeMech(`Tech Busy ${tag}`, ids.marikina)).id;
    ids.mechNotAssignable = (
      await makeMech(`Tech NonAssign ${tag}`, ids.marikina, false)
    ).id;
    ids.mechStaRosa = (await makeMech(`Tech StaRosa ${tag}`, ids.staRosa)).id;

    // Seed closed tickets on truckMain:
    // - 3 closed Brakes tickets in last 90 days (triggers recurringIssues count=3)
    //   The newest closed Brakes ticket has mechAvailOther on TimeEntry (and mechAvailBest assigned),
    //   so lastMechanics must return [mechAvailOther].
    // - 3 closed Engine tickets for mechAvailBest (2 in last 90d, 1 older at 200d)
    // - 1 cancelled ticket with huge odometer (must not affect lastOdometer or commonIssues)
    const mkTicket = (
      seq: string,
      vehicleId: string,
      opts: {
        status: RepairStatus;
        odometer: number;
        createdAt: Date;
        closedAt?: Date | null;
        dueAt?: Date | null;
        priority?: RepairPriority;
        categoryId: string;
        guideId?: string | null;
        description: string;
        mechanics: string[];
        timeEntryMechanics?: { mechanicId: string; removed?: boolean }[];
      },
    ) =>
      db.repairTicket.create({
        data: {
          repairNumber: `NT-${tag}-${seq}`,
          vehicleId,
          garageId: ids.marikina,
          driverId: ids.driver,
          odometer: opts.odometer,
          repairStatus: opts.status,
          priority: opts.priority ?? RepairPriority.MEDIUM,
          createdAt: opts.createdAt,
          closedAt: opts.closedAt ?? null,
          dueAt: opts.dueAt ?? null,
          issues: {
            create: [
              {
                categoryId: opts.categoryId,
                knowledgeEntryId: opts.guideId ?? null,
                description: opts.description,
              },
            ],
          },
          assignments: {
            create: opts.mechanics.map((mechanicId) => ({ mechanicId })),
          },
          ...(opts.timeEntryMechanics?.length
            ? {
                timeEntries: {
                  create: opts.timeEntryMechanics.map((te) => ({
                    mechanicId: te.mechanicId,
                    startedAt: opts.createdAt,
                    endedAt:
                      opts.closedAt ??
                      new Date(opts.createdAt.getTime() + 3_600_000),
                    capAt: new Date(opts.createdAt.getTime() + 4 * 3_600_000),
                    startSource: TimeSource.WEB,
                    removedAt: te.removed ? opts.createdAt : null,
                  })),
                },
              }
            : {}),
        },
      });

    // 3 closed Brakes tickets on truckMain in last 90 days (for recurringIssues + recentRepairs + commonIssues)
    await mkTicket('B1', ids.truckMain, {
      status: RepairStatus.CLOSED,
      odometer: 12500,
      createdAt: daysAgo(50),
      closedAt: daysAgo(49),
      categoryId: ids.catBrakes,
      guideId: ids.guideBrakeActive,
      description: '[Brakes] Wear: pads',
      mechanics: [ids.mechAvailBest],
    });
    await mkTicket('B2', ids.truckMain, {
      status: RepairStatus.CLOSED,
      odometer: 13000,
      createdAt: daysAgo(30),
      closedAt: daysAgo(29),
      categoryId: ids.catBrakes,
      guideId: ids.guideBrakeActive,
      description: '[Brakes] Wear: rotor',
      mechanics: [ids.mechAvailBest],
    });
    await mkTicket('B3', ids.truckMain, {
      status: RepairStatus.CLOSED,
      odometer: 13500,
      createdAt: daysAgo(10),
      closedAt: daysAgo(9),
      categoryId: ids.catBrakes,
      guideId: ids.guideBrakeActive,
      description: '[Brakes] Caliper seized: sticky brake',
      mechanics: [ids.mechAvailBest],
      // mechAvailOther has active time entry; mechBusy has REMOVED time entry (must be ignored)
      timeEntryMechanics: [
        { mechanicId: ids.mechAvailOther },
        { mechanicId: ids.mechBusy, removed: true },
      ],
    });

    // 3 closed Engine tickets for mechAvailBest on truckSibling (same make/model):
    // 2 within 90 days + 1 at 120 days (tests fixes90 = 2, latestFixes = 2, commonIssues >= 2)
    await mkTicket('E1', ids.truckSibling, {
      status: RepairStatus.CLOSED,
      odometer: 21000,
      createdAt: daysAgo(120),
      closedAt: daysAgo(119),
      categoryId: ids.catEngine,
      guideId: ids.guideEngineActive,
      description: '[Engine] Fuel: misfire 1',
      mechanics: [ids.mechAvailBest],
    });
    await mkTicket('E2', ids.truckSibling, {
      status: RepairStatus.CLOSED,
      odometer: 22000,
      createdAt: daysAgo(20),
      closedAt: daysAgo(19),
      categoryId: ids.catEngine,
      guideId: ids.guideEngineActive,
      description: '[Engine] Fuel: misfire 2',
      mechanics: [ids.mechAvailBest],
    });
    await mkTicket('E3', ids.truckSibling, {
      status: RepairStatus.CLOSED,
      odometer: 23000,
      createdAt: daysAgo(5),
      closedAt: daysAgo(4),
      categoryId: ids.catEngine,
      guideId: ids.guideEngineActive,
      description: '[Engine] Fuel: misfire 3',
      mechanics: [ids.mechAvailBest],
    });

    // Inactive & draft guides used >= 2 times on same model (must NOT appear in commonIssues)
    for (const seq of ['I1', 'I2']) {
      await mkTicket(seq, ids.truckSibling, {
        status: RepairStatus.CLOSED,
        odometer: 23100,
        createdAt: daysAgo(15),
        closedAt: daysAgo(14),
        categoryId: ids.catBrakes,
        guideId: ids.guideInactive,
        description: '[Brakes] Old: inactive',
        mechanics: [ids.mechAvailOther],
      });
    }
    for (const seq of ['D1', 'D2']) {
      await mkTicket(seq, ids.truckSibling, {
        status: RepairStatus.CLOSED,
        odometer: 23200,
        createdAt: daysAgo(15),
        closedAt: daysAgo(14),
        categoryId: ids.catBrakes,
        guideId: ids.guideDraft,
        description: '[Brakes] Draft: draft',
        mechanics: [ids.mechAvailOther],
      });
    }

    // Cancelled ticket with huge odometer on truckMain (must be ignored by lastOdometer)
    await mkTicket('CANC', ids.truckMain, {
      status: RepairStatus.CANCELLED,
      odometer: 999999,
      createdAt: daysAgo(2),
      closedAt: daysAgo(2),
      categoryId: ids.catBrakes,
      guideId: ids.guideBrakeActive,
      description: '[Brakes] Cancelled: nope',
      mechanics: [],
    });

    // Open ticket on truckOpen with mechBusy on a running clock
    const openDue = new Date(refNow.getTime() + 12 * 3_600_000);
    const openTicket = await db.repairTicket.create({
      data: {
        repairNumber: `NT-${tag}-OPEN`,
        vehicleId: ids.truckOpen,
        garageId: ids.marikina,
        driverId: ids.driver,
        odometer: 15500,
        repairStatus: RepairStatus.IN_PROGRESS,
        priority: RepairPriority.HIGH,
        dueAt: openDue,
        issues: {
          create: [
            {
              categoryId: ids.catCooling,
              description: '[Cooling] Hose burst: leaking coolant',
            },
          ],
        },
        assignments: {
          create: [{ mechanicId: ids.mechBusy }],
        },
      },
    });
    await db.timeEntry.create({
      data: {
        repairTicketId: openTicket.id,
        mechanicId: ids.mechBusy,
        startedAt: new Date(refNow.getTime() - 3_600_000),
        endedAt: null,
        removedAt: null,
        capAt: new Date(refNow.getTime() + 3 * 3_600_000),
        startSource: TimeSource.WEB,
      },
    });
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  it('Task 5: create with automatic due date matches computeDueAt (AC-9, AC-22)', async () => {
    const adminAbility = ability(adminUser.sub, defaultKeys(['ADMIN']));
    const truck = await db.vehicle.findUniqueOrThrow({
      where: { id: ids.truckCreateAuto },
    });
    const dto: CreateRepairDto = {
      vehiclePlate: truck.plateNumber,
      garageLocation: `NT-Marikina-${tag}`,
      driverId: ids.driver,
      accountType: 'ONLINE',
      odometerReading: 8500,
      priority: 'MEDIUM',
      mechanics: [{ id: ids.mechAvailBest }, { id: ids.mechAvailOther }],
      issues: [
        {
          categoryId: ids.catBrakes,
          knowledgeEntryId: ids.guideBrakeActive,
          rootCause: 'Wear',
          description: 'Pads thin',
        },
        {
          categoryId: ids.catEngine,
          knowledgeEntryId: ids.guideEngineActive,
          rootCause: 'Fuel',
          description: 'Rough idle',
        },
      ],
    };

    const created = await repairs.create(dto, adminUser as never, adminAbility);
    const saved = await db.repairTicket.findUniqueOrThrow({
      where: { id: created.id },
    });

    // 4h (guideBrakeActive estimate) + 36h (guideEngineActive estimate) = 40h < MEDIUM 72h -> PRIORITY
    const expected = computeDueAt(
      { priority: 'MEDIUM', createdAt: saved.createdAt },
      [
        {
          id: '1',
          description: '',
          categoryName: 'Brakes',
          categoryFixHours: 6,
          knowledgeEntryId: ids.guideBrakeActive,
          estimatedHours: 4,
        },
        {
          id: '2',
          description: '',
          categoryName: 'Engine',
          categoryFixHours: 48,
          knowledgeEntryId: ids.guideEngineActive,
          estimatedHours: 36,
        },
      ],
      dueSettings(settings),
      new Map(),
      saved.createdAt,
    );
    expect(saved.dueAt?.toISOString()).toBe(expected.dueAt.toISOString());
    expect(saved.dueAtSource).toBe(expected.source);
    expect(saved.repairStatus).toBe(RepairStatus.ASSIGNED);
  });

  it('Task 5: create with custom dueAt (>90 days) saves MANUAL + audit row, rejects past / missing permission / wrong garage mechanic (AC-23, AC-24, AC-25)', async () => {
    const adminAbility = ability(adminUser.sub, defaultKeys(['ADMIN']));
    const createOnlyAbility = ability(chiefUser.sub, ['ticket.create']);
    const truck = await db.vehicle.findUniqueOrThrow({
      where: { id: ids.truckCreateManual },
    });
    const base: CreateRepairDto = {
      vehiclePlate: truck.plateNumber,
      garageLocation: `NT-Marikina-${tag}`,
      driverId: ids.driver,
      accountType: 'ONLINE',
      odometerReading: 8500,
      priority: 'LOW',
      issues: [
        {
          categoryId: ids.catBrakes,
          rootCause: 'Wear',
          description: 'Check pads',
        },
      ],
    };

    // Missing ticket.due_date.edit -> 403
    const tomorrow = new Date(Date.now() + 24 * 3_600_000).toISOString();
    await expect(
      repairs.create(
        { ...base, dueAt: tomorrow },
        chiefUser as never,
        createOnlyAbility,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // Past dueAt -> 400 DUE_DATE_OUT_OF_RANGE
    const past = new Date(Date.now() - 60_000).toISOString();
    await expect(
      repairs.create(
        { ...base, dueAt: past },
        adminUser as never,
        adminAbility,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'DUE_DATE_OUT_OF_RANGE' },
    });

    // Mechanics without ticket.assign -> 403
    await expect(
      repairs.create(
        { ...base, mechanics: [{ id: ids.mechAvailBest }] },
        chiefUser as never,
        createOnlyAbility,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // Mechanic from another garage -> 400 MECHANIC_NOT_ASSIGNABLE
    await expect(
      repairs.create(
        { ...base, mechanics: [{ id: ids.mechStaRosa }] },
        adminUser as never,
        adminAbility,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'MECHANIC_NOT_ASSIGNABLE' },
    });

    // Non-assignable mechanic in same garage -> 400 MECHANIC_NOT_ASSIGNABLE
    await expect(
      repairs.create(
        { ...base, mechanics: [{ id: ids.mechNotAssignable }] },
        adminUser as never,
        adminAbility,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Custom dueAt > 90 days away succeeds (AC-23, AC-25)
    const farDue = new Date(Date.now() + 120 * 24 * 3_600_000);
    farDue.setMilliseconds(0);
    const created = await repairs.create(
      { ...base, dueAt: farDue.toISOString() },
      adminUser as never,
      adminAbility,
    );
    const saved = await db.repairTicket.findUniqueOrThrow({
      where: { id: created.id },
      include: { auditLogs: { orderBy: { createdAt: 'asc' } } },
    });
    expect(saved.dueAtSource).toBe('MANUAL');
    expect(saved.dueAt?.toISOString()).toBe(farDue.toISOString());
    const dueAudit = saved.auditLogs.find((a) => a.action === 'TICKET_EDITED');
    expect(dueAudit).toBeDefined();
    expect(dueAudit?.note).toBeNull();
    expect(dueAudit?.changes).toEqual([
      { field: 'dueAt', before: null, after: farDue.toISOString() },
    ]);

    // changeDueDate also allows > 90 days out (AC-25)
    const evenFurther = new Date(Date.now() + 150 * 24 * 3_600_000);
    evenFurther.setMilliseconds(0);
    await edits.changeDueDate(
      saved.id,
      {
        lastUpdatedAt: saved.updatedAt.toISOString(),
        dueAt: evenFurther.toISOString(),
        reason: 'Parts on long backorder',
      },
      adminUser as never,
      adminAbility,
    );
    const edited = await db.repairTicket.findUniqueOrThrow({
      where: { id: saved.id },
    });
    expect(edited.dueAt?.toISOString()).toBe(evenFurther.toISOString());
  });

  it('Task 6: trucks lists active linked trucks with lastOdometer and openTicket, masks outside garages for limited callers, and scopes trips (AC-1, AC-2, AC-26)', async () => {
    const adminAbility = ability(adminUser.sub, defaultKeys(['ADMIN']));
    const allTrucks = await newTicket.trucks(adminAbility);
    const byId = new Map(allTrucks.map((t) => [t.id, t]));

    expect(byId.has(ids.truckUnlinked)).toBe(false);
    expect(byId.get(ids.truckMain)).toMatchObject({
      id: ids.truckMain,
      homeGarage: { id: ids.marikina, name: `NT-Marikina-${tag}` },
      // Cancelled ticket's 999999 ignored; highest non-cancelled ticket odometer is 13500
      lastOdometer: 13500,
      openTicket: null,
    });
    expect(byId.get(ids.truckOpen)?.openTicket).toMatchObject({
      repairNumber: `NT-${tag}-OPEN`,
      repairStatus: RepairStatus.IN_PROGRESS,
    });
    expect(byId.get(ids.truckStaRosa)).toMatchObject({
      lastOdometer: 5000,
      openTicket: null,
    });

    // Limited Chief of Marikina: trucks in Marikina show lastOdometer/openTicket;
    // trucks in Sta. Rosa show plate, model and homeGarage only (lastOdometer & openTicket null)
    const chiefMarikina = ability(
      chiefUser.sub,
      ['ticket.create', 'ticket.view_all'],
      [ids.marikina],
    );
    const limitedTrucks = await newTicket.trucks(chiefMarikina);
    const limitedById = new Map(limitedTrucks.map((t) => [t.id, t]));
    expect(limitedById.get(ids.truckMain)?.lastOdometer).toBe(13500);
    expect(limitedById.get(ids.truckOpen)?.openTicket?.repairNumber).toBe(
      `NT-${tag}-OPEN`,
    );
    expect(limitedById.get(ids.truckStaRosa)).toMatchObject({
      id: ids.truckStaRosa,
      homeGarage: { id: ids.staRosa, name: `NT-StaRosa-${tag}` },
      lastOdometer: null,
      openTicket: null,
    });

    // Trips scoped for limited Chief of Marikina
    await expect(
      newTicket.trips(ids.staRosa, chiefMarikina, refNow),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'OTHER_GARAGE' },
    });

    forVehicleMock.mockImplementation((vid: string) =>
      Promise.resolve(
        vid === ids.truckMain
          ? {
              available: true,
              items: [
                {
                  bookingNumber: 'BK-DROP',
                  jobOrderNumber: null,
                  serviceDate: '2026-12-11',
                  dispatchTime: '06:00',
                  status: 'CANCELLED',
                },
                {
                  bookingNumber: 'BK-NEXT',
                  jobOrderNumber: 'JO-1',
                  serviceDate: '2026-12-12',
                  dispatchTime: '08:00',
                  status: 'CONFIRMED',
                },
              ],
            }
          : { available: false },
      ),
    );
    const trips = await newTicket.trips(ids.marikina, chiefMarikina, refNow);
    const mainTrip = trips.find((t) => t.vehicleId === ids.truckMain);
    const openTrip = trips.find((t) => t.vehicleId === ids.truckOpen);
    expect(mainTrip).toEqual({
      vehicleId: ids.truckMain,
      available: true,
      next: {
        bookingNumber: 'BK-NEXT',
        jobOrderNumber: 'JO-1',
        serviceDate: '2026-12-12',
        dispatchTime: '08:00',
        status: 'CONFIRMED',
      },
      countThisWeek: 1,
    });
    expect(openTrip).toEqual({
      vehicleId: ids.truckOpen,
      available: false,
      next: null,
      countThisWeek: 0,
    });
  });

  it('Task 7: vehicleSummary returns recentRepairs, widened openTicket, commonIssues and recurringIssues lastMechanics (AC-3, AC-4, AC-7, AC-8)', async () => {
    const mainSummary = await configService.vehicleSummary(
      ids.truckMain,
      refNow,
    );
    expect(mainSummary.recentRepairs.map((r) => r.repairNumber)).toEqual([
      `NT-${tag}-B3`,
      `NT-${tag}-B2`,
      `NT-${tag}-B1`,
    ]);
    expect(mainSummary.recentRepairs[0]).toMatchObject({
      work: `NT Brake Caliper ${tag}`,
      categoryIds: [ids.catBrakes],
      mechanics: [`Tech Alpha ${tag}`],
    });

    // commonIssues: active guides with >=2 uses on Make+ModelA in last 12 months (excludes inactive, draft, cancelled)
    expect(mainSummary.commonIssues).toEqual([
      {
        knowledgeEntryId: ids.guideBrakeActive,
        name: `NT Brake Caliper ${tag}`,
        categoryId: ids.catBrakes,
        count: 3,
      },
      {
        knowledgeEntryId: ids.guideEngineActive,
        name: `NT Injector Clean ${tag}`,
        categoryId: ids.catEngine,
        count: 3,
      },
    ]);

    // recurringIssues: Brakes reached 3 in 90d; lastTicket B3 had TimeEntry for mechAvailOther (and removed for mechBusy)
    expect(mainSummary.recurringIssues).toHaveLength(1);
    expect(mainSummary.recurringIssues[0]).toMatchObject({
      categoryId: ids.catBrakes,
      count: 3,
      lastRepairNumber: `NT-${tag}-B3`,
      lastMechanics: [{ id: ids.mechAvailOther, name: `Tech Beta ${tag}` }],
    });
    expect(mainSummary.recurringIssues[0].lastTicketId).toBeTruthy();

    // Other model has no common issues
    const otherSummary = await configService.vehicleSummary(
      ids.truckOtherModel,
      refNow,
    );
    expect(otherSummary.commonIssues).toEqual([]);

    // Widened openTicket on truckOpen
    const openSummary = await configService.vehicleSummary(
      ids.truckOpen,
      refNow,
    );
    expect(openSummary.openTicket).toMatchObject({
      repairNumber: `NT-${tag}-OPEN`,
      repairStatus: RepairStatus.IN_PROGRESS,
      priority: RepairPriority.HIGH,
      issues: [`NT-Cooling-${tag}`],
      mechanics: [`Tech Busy ${tag}`],
    });
    expect(openSummary.openTicket?.dueAt).toBeTruthy();
  });

  it('Task 8: assignees lists garage assignable mechanics with rightNow, openJobs, fixes90, latestFixes, lastOnTruck and enforces garage scope (AC-15, AC-16, AC-26)', async () => {
    const chiefMarikina = ability(
      chiefUser.sub,
      ['ticket.assign', 'ticket.view_all'],
      [ids.marikina],
    );

    // Limited Chief of Marikina asking Sta. Rosa -> 403 (AC-26)
    await expect(
      newTicket.assignees({ garageId: ids.staRosa }, chiefMarikina, refNow),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'OTHER_GARAGE' },
    });

    const list = await newTicket.assignees(
      {
        garageId: ids.marikina,
        vehicleId: ids.truckMain,
        categoryIds: [ids.catBrakes, ids.catEngine],
      },
      chiefMarikina,
      refNow,
    );

    // Excludes mechNotAssignable and mechStaRosa
    expect(list.map((m) => m.id)).toEqual([
      ids.mechAvailBest,
      ids.mechAvailOther,
      ids.mechBusy,
    ]);

    const best = list[0];
    expect(best.rightNow).toEqual({
      state: 'AVAILABLE',
      plate: null,
      repairNumber: null,
      dueAt: null,
    });
    // 3 Brakes + 2 Engine in last 90 days (E1 at 120 days excluded from fixes90)
    expect(best.fixes90).toEqual([
      { categoryId: ids.catBrakes, count: 3 },
      { categoryId: ids.catEngine, count: 2 },
    ]);
    // At most 2 latestFixes per asked category (2 Brakes + 2 Engine = 4)
    expect(
      best.latestFixes.filter((f) => f.categoryId === ids.catBrakes),
    ).toHaveLength(2);
    expect(
      best.latestFixes.filter((f) => f.categoryId === ids.catEngine),
    ).toHaveLength(2);
    expect(best.lastOnTruck).toMatchObject({
      work: `NT Brake Caliper ${tag}`,
    });

    const busy = list[2];
    expect(busy.rightNow).toMatchObject({
      state: 'ON_TICKET',
      repairNumber: `NT-${tag}-OPEN`,
    });
    expect(busy.openJobs).toHaveLength(1);
    expect(busy.openJobs[0]).toMatchObject({
      repairNumber: `NT-${tag}-OPEN`,
      work: 'Hose burst',
    });
    expect(busy.lastOnTruck).toBeNull();
  });

  it('Task 10: seed helpers ensure every active assignable mechanic has a home garage and a recurring story exists', async () => {
    const unhomed = await db.mechanic.create({
      data: {
        authUserId: randomUUID(),
        email: `unhomed.${tag.toLowerCase()}@welinc.test`,
        name: `Unhomed ${tag}`,
        isActive: true,
        assignable: true,
        garageId: null,
      },
    });
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await seedMechanicHomeGarages(db);
      await ensureRecurringStory(db, refNow.getTime());
    } finally {
      log.mockRestore();
    }
    const after = await db.mechanic.findUniqueOrThrow({
      where: { id: unhomed.id },
      select: { garageId: true },
    });
    expect(after.garageId).not.toBeNull();
  });
});
