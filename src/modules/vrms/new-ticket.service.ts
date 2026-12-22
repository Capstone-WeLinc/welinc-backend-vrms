import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, RepairStatus } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { SettingsService } from '../../settings/settings.service';
import { PrismaService } from '../../shared/prisma.service';
import type { BmsTrip } from '../integrations/bms/bms-schedule.client';
import {
  UpcomingTripsService,
  type UpcomingTrips,
} from '../integrations/bms/upcoming-trips.service';
import { dueSettings, MAX_ISSUE_HOURS } from './due-dates';
import { vehicleOdometerFloors } from './odometer';
import { inCallerGarages } from './ticket-access';
import { issueWorkText } from './ticket-inputs';
import { OPEN_STATUSES } from './ticket-statuses';
import { manilaDayStart } from './time-log/time-rules';

// Spec 0048: read context routes for the three-step New ticket form.

export const TRIPS_CONCURRENCY = 4;
export const TRIPS_CACHE_TTL_MS = 5 * 60_000;
export const TRIPS_FAILURE_CACHE_TTL_MS = 60_000;

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const NINETY_DAYS_MS = 90 * DAY_MS;

const DROPPED_TRIP_STATUSES = new Set(['CANCELLED', 'CANCELED', 'COMPLETED']);

export type NewTicketOptions = {
  priorityHours: {
    CRITICAL: number;
    HIGH: number;
    MEDIUM: number;
    LOW: number;
  };
  maxIssueHours: number;
  shiftEnd: number;
  canSetDueDate: boolean;
  canAssign: boolean;
};

export type NewTicketTruck = {
  id: string;
  plateNumber: string;
  make: string | null;
  model: string;
  homeGarage: { id: string; name: string } | null;
  lastOdometer: number | null;
  openTicket: {
    id: string;
    repairNumber: string;
    repairStatus: RepairStatus;
  } | null;
};

export type NewTicketTruckTrips = {
  vehicleId: string;
  available: boolean;
  next: BmsTrip | null;
  countThisWeek: number;
};

export type NewTicketAssignee = {
  id: string;
  name: string;
  /** Lowercased copy from welinc-auth; null with no login. The pickers show and search it (QA). */
  email: string | null;
  /** The mechanic's own garage; the pickers label one that differs from the ticket's. */
  homeGarage: { id: string; name: string } | null;
  rightNow: {
    state: 'AVAILABLE' | 'ON_TICKET';
    plate: string | null;
    repairNumber: string | null;
    dueAt: string | null;
  };
  openJobs: {
    repairNumber: string;
    plate: string;
    work: string;
    dueAt: string | null;
  }[];
  fixes90: { categoryId: string; count: number }[];
  latestFixes: { work: string; closedAt: string; categoryId: string }[];
  lastOnTruck: { closedAt: string; work: string } | null;
};

/** Converts a BMS trip's Manila date + optional time (null -> 00:00) into an instant. */
export function tripInstant(
  trip: Pick<BmsTrip, 'serviceDate' | 'dispatchTime'>,
): Date {
  const time = trip.dispatchTime ?? '00:00';
  return new Date(`${trip.serviceDate}T${time}:00+08:00`);
}

function isDroppedTripStatus(status: string): boolean {
  return DROPPED_TRIP_STATUSES.has(status.trim().toUpperCase());
}

/**
 * Spec 0048, AC-2: drops cancelled and completed trips, picks the soonest upcoming trip, and
 * counts upcoming trips in the next 7 days.
 */
export function summarizeTruckTrips(
  vehicleId: string,
  result: UpcomingTrips,
  now: Date,
): NewTicketTruckTrips {
  if (!result.available) {
    return { vehicleId, available: false, next: null, countThisWeek: 0 };
  }
  const dayStartMs = manilaDayStart(now).getTime();
  const nowMs = now.getTime();
  const weekEndMs = nowMs + WEEK_MS;

  const upcoming = result.items
    .filter((item) => !isDroppedTripStatus(item.status))
    .map((item) => ({ item, atMs: tripInstant(item).getTime() }))
    .filter(({ item, atMs }) =>
      item.dispatchTime !== null ? atMs >= nowMs : atMs >= dayStartMs,
    )
    .sort((a, b) => a.atMs - b.atMs);

  const next = upcoming[0]?.item ?? null;
  const countThisWeek = upcoming.filter(({ atMs }) => atMs <= weekEndMs).length;
  return { vehicleId, available: true, next, countThisWeek };
}

/** Runs `fn` over `items` with at most `limit` promises in flight, preserving order. */
export async function runBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await fn(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function throwOtherGarage(): never {
  throw new ForbiddenException({
    statusCode: 403,
    code: 'OTHER_GARAGE',
    message: "You don't handle this garage.",
  });
}

@Injectable()
export class NewTicketService {
  private readonly tripsCache = new Map<
    string,
    { result: UpcomingTrips; expiresAt: number }
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly upcomingTrips: UpcomingTripsService,
  ) {}

  /** GET /vrms/repairs/new/options (AC-9, AC-11, AC-15, AC-16) */
  options(ability: AppAbility): NewTicketOptions {
    const { priorityHours } = dueSettings(this.settings);
    return {
      priorityHours,
      maxIssueHours: MAX_ISSUE_HOURS,
      shiftEnd: this.settings.get('timelog.shift_end'),
      canSetDueDate: ability.can('ticket.due_date.edit', 'Permission'),
      canAssign: ability.can('ticket.assign', 'Permission'),
    };
  }

  /** GET /vrms/repairs/new/trucks (AC-1, AC-2, AC-26) */
  async trucks(ability: AppAbility): Promise<NewTicketTruck[]> {
    const vehicles = await this.prisma.vehicle.findMany({
      where: { isActive: true, deletedAt: null, vmmsVehicleId: { not: null } },
      select: {
        id: true,
        plateNumber: true,
        make: true,
        model: true,
        garage: { select: { id: true, name: true } },
      },
      orderBy: { plateNumber: 'asc' },
    });
    if (vehicles.length === 0) return [];

    // Spec 0048 Security model: for a limited caller (spec 0046), trucks outside their garages
    // show plate, model and home garage only (lastOdometer and openTicket are null).
    const inScopeIds = vehicles
      .filter((v) => inCallerGarages(ability, v.garage?.id ?? null))
      .map((v) => v.id);

    const [floors, openRows] =
      inScopeIds.length > 0
        ? await Promise.all([
            vehicleOdometerFloors(this.prisma, inScopeIds),
            this.prisma.repairTicket.findMany({
              where: {
                vehicleId: { in: inScopeIds },
                repairStatus: { in: OPEN_STATUSES },
              },
              orderBy: { createdAt: 'desc' },
              select: {
                id: true,
                vehicleId: true,
                repairNumber: true,
                repairStatus: true,
              },
            }),
          ])
        : [new Map<string, number | null>(), []];

    const openByVehicle = new Map<
      string,
      { id: string; repairNumber: string; repairStatus: RepairStatus }
    >();
    for (const row of openRows) {
      if (!openByVehicle.has(row.vehicleId)) {
        openByVehicle.set(row.vehicleId, {
          id: row.id,
          repairNumber: row.repairNumber,
          repairStatus: row.repairStatus,
        });
      }
    }

    return vehicles.map((v) => {
      const inScope = inCallerGarages(ability, v.garage?.id ?? null);
      return {
        id: v.id,
        plateNumber: v.plateNumber,
        make: v.make,
        model: v.model,
        homeGarage: v.garage ? { id: v.garage.id, name: v.garage.name } : null,
        lastOdometer: inScope ? (floors.get(v.id) ?? null) : null,
        openTicket: inScope ? (openByVehicle.get(v.id) ?? null) : null,
      };
    });
  }

  /** GET /vrms/repairs/new/trips?garageId=... (AC-2, AC-26) */
  async trips(
    garageId: string,
    ability: AppAbility,
    now = new Date(),
  ): Promise<NewTicketTruckTrips[]> {
    if (!inCallerGarages(ability, garageId)) throwOtherGarage();

    const vehicles = await this.prisma.vehicle.findMany({
      where: {
        garageId,
        isActive: true,
        deletedAt: null,
        vmmsVehicleId: { not: null },
      },
      select: { id: true },
      orderBy: { plateNumber: 'asc' },
    });
    if (vehicles.length === 0) return [];

    return runBounded(vehicles, TRIPS_CONCURRENCY, async ({ id }) => {
      const raw = await this.readTripsCached(id, now);
      return summarizeTruckTrips(id, raw, now);
    });
  }

  private async readTripsCached(
    vehicleId: string,
    now: Date,
  ): Promise<UpcomingTrips> {
    const nowMs = now.getTime();
    const cached = this.tripsCache.get(vehicleId);
    if (cached && cached.expiresAt > nowMs) {
      return cached.result;
    }
    const result = await this.upcomingTrips.forVehicle(vehicleId);
    this.tripsCache.set(vehicleId, {
      result,
      expiresAt:
        nowMs +
        (result.available ? TRIPS_CACHE_TTL_MS : TRIPS_FAILURE_CACHE_TTL_MS),
    });
    return result;
  }

  /** GET /vrms/repairs/new/assignees?garageId=...&vehicleId=...&categoryIds=... (AC-15, AC-16, AC-26) */
  async assignees(
    input: {
      garageId: string;
      vehicleId?: string;
      categoryIds?: string[];
      search?: string;
    },
    ability: AppAbility,
    now = new Date(),
  ): Promise<NewTicketAssignee[]> {
    if (!inCallerGarages(ability, input.garageId)) throwOtherGarage();

    // The list is the garage's own mechanics. Only a search adds matching people from other
    // garages (spec 0046, AC-15).
    const search = input.search?.trim();
    const mechanics = await this.prisma.mechanic.findMany({
      where: {
        isActive: true,
        assignable: true,
        ...(search
          ? {
              OR: [
                { garageId: input.garageId },
                { name: { contains: search, mode: 'insensitive' as const } },
                { email: { contains: search, mode: 'insensitive' as const } },
              ],
            }
          : { garageId: input.garageId }),
      },
      select: {
        id: true,
        name: true,
        email: true,
        garage: { select: { id: true, name: true } },
      },
      orderBy: { name: 'asc' },
    });
    if (mechanics.length === 0) return [];

    const mechanicIds = mechanics.map((m) => m.id);
    const categoryIds = [...new Set(input.categoryIds ?? [])];
    const since90 = new Date(now.getTime() - NINETY_DAYS_MS);

    const [
      runningClocks,
      openAssignments,
      fixes90Rows,
      latestFixRows,
      lastOnTruckRows,
    ] = await Promise.all([
      this.prisma.timeEntry.findMany({
        where: {
          mechanicId: { in: mechanicIds },
          endedAt: null,
          removedAt: null,
        },
        select: {
          mechanicId: true,
          repairTicket: {
            select: {
              repairNumber: true,
              dueAt: true,
              vehicle: { select: { plateNumber: true } },
            },
          },
        },
      }),
      this.prisma.ticketAssignment.findMany({
        where: {
          mechanicId: { in: mechanicIds },
          repairTicket: { repairStatus: { in: OPEN_STATUSES } },
        },
        select: {
          mechanicId: true,
          repairTicket: {
            select: {
              repairNumber: true,
              dueAt: true,
              createdAt: true,
              vehicle: { select: { plateNumber: true } },
              issues: {
                orderBy: { createdAt: 'asc' },
                take: 1,
                select: {
                  description: true,
                  knowledgeEntry: { select: { name: true } },
                },
              },
            },
          },
        },
      }),
      categoryIds.length > 0
        ? this.prisma.$queryRaw<
            { mechanicId: string; categoryId: string; count: number }[]
          >(Prisma.sql`
            SELECT ta.mechanic_id AS "mechanicId",
                   ri.category_id AS "categoryId",
                   count(DISTINCT t.id)::int AS "count"
            FROM ticket_assignments ta
            JOIN repair_tickets t ON t.id = ta.repair_ticket_id
            JOIN repair_issues ri ON ri.repair_ticket_id = t.id
            WHERE ta.mechanic_id = ANY(${mechanicIds}::uuid[])
              AND t.repair_status = 'CLOSED'
              AND t.closed_at >= ${since90}
              AND ri.category_id = ANY(${categoryIds}::uuid[])
            GROUP BY ta.mechanic_id, ri.category_id
          `)
        : Promise.resolve([]),
      categoryIds.length > 0
        ? this.prisma.$queryRaw<
            {
              mechanicId: string;
              categoryId: string;
              closedAt: Date;
              description: string;
              entryName: string | null;
            }[]
          >(Prisma.sql`
            WITH per_ticket_cat AS (
              SELECT DISTINCT ON (ta.mechanic_id, ri.category_id, t.id)
                     ta.mechanic_id AS mechanic_id,
                     ri.category_id AS category_id,
                     t.id AS ticket_id,
                     t.closed_at AS closed_at,
                     ri.description AS description,
                     ke.name AS entry_name
              FROM ticket_assignments ta
              JOIN repair_tickets t ON t.id = ta.repair_ticket_id
              JOIN repair_issues ri ON ri.repair_ticket_id = t.id
              LEFT JOIN knowledge_entries ke ON ke.id = ri.knowledge_entry_id
              WHERE ta.mechanic_id = ANY(${mechanicIds}::uuid[])
                AND t.repair_status = 'CLOSED'
                AND t.closed_at IS NOT NULL
                AND ri.category_id = ANY(${categoryIds}::uuid[])
              ORDER BY ta.mechanic_id, ri.category_id, t.id, ri.created_at ASC
            ),
            ranked AS (
              SELECT mechanic_id, category_id, closed_at, description, entry_name,
                     ROW_NUMBER() OVER (
                       PARTITION BY mechanic_id, category_id
                       ORDER BY closed_at DESC, ticket_id DESC
                     ) AS rn
              FROM per_ticket_cat
            )
            SELECT mechanic_id AS "mechanicId",
                   category_id AS "categoryId",
                   closed_at AS "closedAt",
                   description AS "description",
                   entry_name AS "entryName"
            FROM ranked
            WHERE rn <= 2
            ORDER BY mechanic_id, closed_at DESC
          `)
        : Promise.resolve([]),
      input.vehicleId
        ? this.prisma.$queryRaw<
            {
              mechanicId: string;
              closedAt: Date;
              description: string | null;
              entryName: string | null;
            }[]
          >(Prisma.sql`
            WITH latest AS (
              SELECT DISTINCT ON (ta.mechanic_id)
                     ta.mechanic_id AS mechanic_id,
                     t.id AS ticket_id,
                     t.closed_at AS closed_at
              FROM ticket_assignments ta
              JOIN repair_tickets t ON t.id = ta.repair_ticket_id
              WHERE ta.mechanic_id = ANY(${mechanicIds}::uuid[])
                AND t.vehicle_id = ${input.vehicleId}::uuid
                AND t.repair_status = 'CLOSED'
                AND t.closed_at IS NOT NULL
              ORDER BY ta.mechanic_id, t.closed_at DESC, t.created_at DESC
            )
            SELECT l.mechanic_id AS "mechanicId",
                   l.closed_at AS "closedAt",
                   first_issue.description AS "description",
                   first_issue.entry_name AS "entryName"
            FROM latest l
            LEFT JOIN LATERAL (
              SELECT ri.description, ke.name AS entry_name
              FROM repair_issues ri
              LEFT JOIN knowledge_entries ke ON ke.id = ri.knowledge_entry_id
              WHERE ri.repair_ticket_id = l.ticket_id
              ORDER BY ri.created_at ASC
              LIMIT 1
            ) first_issue ON true
          `)
        : Promise.resolve([]),
    ]);

    const clockByMechanic = new Map(
      runningClocks.map((c) => [c.mechanicId, c.repairTicket]),
    );

    const openJobsByMechanic = new Map<
      string,
      {
        repairNumber: string;
        plate: string;
        work: string;
        dueAt: string | null;
        dueAtMs: number;
        createdAtMs: number;
      }[]
    >();
    for (const a of openAssignments) {
      const list = openJobsByMechanic.get(a.mechanicId) ?? [];
      list.push({
        repairNumber: a.repairTicket.repairNumber,
        plate: a.repairTicket.vehicle.plateNumber,
        work: issueWorkText(a.repairTicket.issues[0]),
        dueAt: a.repairTicket.dueAt?.toISOString() ?? null,
        dueAtMs: a.repairTicket.dueAt?.getTime() ?? Number.POSITIVE_INFINITY,
        createdAtMs: a.repairTicket.createdAt.getTime(),
      });
      openJobsByMechanic.set(a.mechanicId, list);
    }

    const fixes90ByMechanic = new Map<string, Map<string, number>>();
    for (const row of fixes90Rows) {
      let counts = fixes90ByMechanic.get(row.mechanicId);
      if (!counts) {
        counts = new Map();
        fixes90ByMechanic.set(row.mechanicId, counts);
      }
      counts.set(row.categoryId, row.count);
    }

    const latestByMechanic = new Map<
      string,
      { work: string; closedAt: string; categoryId: string }[]
    >();
    for (const row of latestFixRows) {
      const list = latestByMechanic.get(row.mechanicId) ?? [];
      list.push({
        work: issueWorkText({
          description: row.description,
          knowledgeEntry: row.entryName ? { name: row.entryName } : null,
        }),
        closedAt: row.closedAt.toISOString(),
        categoryId: row.categoryId,
      });
      latestByMechanic.set(row.mechanicId, list);
    }

    const lastTruckByMechanic = new Map<
      string,
      { closedAt: string; work: string }
    >();
    for (const row of lastOnTruckRows) {
      lastTruckByMechanic.set(row.mechanicId, {
        closedAt: row.closedAt.toISOString(),
        work: row.description
          ? issueWorkText({
              description: row.description,
              knowledgeEntry: row.entryName ? { name: row.entryName } : null,
            })
          : '',
      });
    }

    const rows = mechanics.map((m) => {
      const running = clockByMechanic.get(m.id);
      const rightNow = running
        ? {
            state: 'ON_TICKET' as const,
            plate: running.vehicle.plateNumber,
            repairNumber: running.repairNumber,
            dueAt: running.dueAt?.toISOString() ?? null,
          }
        : {
            state: 'AVAILABLE' as const,
            plate: null,
            repairNumber: null,
            dueAt: null,
          };

      const openJobs = (openJobsByMechanic.get(m.id) ?? [])
        .sort(
          (a, b) =>
            a.dueAtMs - b.dueAtMs ||
            a.createdAtMs - b.createdAtMs ||
            a.repairNumber.localeCompare(b.repairNumber),
        )
        .map(({ repairNumber, plate, work, dueAt }) => ({
          repairNumber,
          plate,
          work,
          dueAt,
        }));

      const countMap = fixes90ByMechanic.get(m.id);
      const fixes90 = categoryIds.map((categoryId) => ({
        categoryId,
        count: countMap?.get(categoryId) ?? 0,
      }));
      const fixes90Total = fixes90.reduce((sum, f) => sum + f.count, 0);

      return {
        assignee: {
          id: m.id,
          name: m.name,
          email: m.email,
          homeGarage: m.garage ?? null,
          rightNow,
          openJobs,
          fixes90,
          latestFixes: latestByMechanic.get(m.id) ?? [],
          lastOnTruck: lastTruckByMechanic.get(m.id) ?? null,
        } satisfies NewTicketAssignee,
        fixes90Total,
      };
    });

    // AC-15: available first, then most fixes in 90 days summed over the ticket's systems,
    // then fewest open jobs, then name.
    rows.sort((a, b) => {
      const availA = a.assignee.rightNow.state === 'AVAILABLE' ? 0 : 1;
      const availB = b.assignee.rightNow.state === 'AVAILABLE' ? 0 : 1;
      return (
        availA - availB ||
        b.fixes90Total - a.fixes90Total ||
        a.assignee.openJobs.length - b.assignee.openJobs.length ||
        a.assignee.name.localeCompare(b.assignee.name)
      );
    });

    return rows.map((r) => r.assignee);
  }
}
