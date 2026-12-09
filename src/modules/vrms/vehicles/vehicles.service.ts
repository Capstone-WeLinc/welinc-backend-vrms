import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';
import { decodeCursor, encodeCursor, olderThan } from '../audit-events';
import {
  VEHICLE_CHANGES_PAGE,
  type VehicleChangesQueryDto,
} from '../dto/vehicle-changes-query.dto';
import { OPEN_STATUSES } from '../ticket-statuses';
import {
  type AppAbility,
  canViewCosts,
  garagesOf,
} from '../../../auth/permissions/ability.factory';
import {
  VEHICLE_HISTORY_PAGE,
  type VehicleHistoryQueryDto,
} from '../dto/vehicle-history-query.dto';
import { readableTickets } from '../ticket-access';
import {
  afterCursor,
  decodeHistoryCursor,
  mergeHistory,
  type HistoryCursor,
} from './vehicle-history';

const rowSelect = {
  id: true,
  plateNumber: true,
  model: true,
  make: true,
  truckSizeCategory: true,
  status: true,
  syncedAt: true,
  updatedAt: true,
  vehicleType: { select: { id: true, name: true } },
  garage: { select: { id: true, name: true } },
  // Spec 0020, AC-8: the truck's newest open ticket (at most one by the create rule)
  repairTickets: {
    where: { repairStatus: { in: OPEN_STATUSES } },
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { id: true, repairNumber: true },
  },
} satisfies Prisma.VehicleSelect;

type Row = Prisma.VehicleGetPayload<{ select: typeof rowSelect }>;

const changeSelect = {
  id: true,
  field: true,
  before: true,
  after: true,
  note: true,
  actorName: true,
  createdAt: true,
  repairTicket: { select: { id: true, repairNumber: true } },
} satisfies Prisma.VehicleChangeSelect;

const historyTicketSelect = {
  id: true,
  repairNumber: true,
  repairStatus: true,
  createdAt: true,
  closedAt: true,
  isRepeatRepair: true,
  totalCost: true,
  garage: { select: { name: true } },
  issues: {
    select: {
      description: true,
      resolutionNote: true,
      category: { select: { name: true } },
    },
    orderBy: { createdAt: 'asc' },
  },
  assignments: {
    select: { mechanic: { select: { name: true } } },
    orderBy: { assignedAt: 'asc' },
  },
} satisfies Prisma.RepairTicketSelect;

type HistoryTicketRow = Prisma.RepairTicketGetPayload<{
  select: typeof historyTicketSelect;
}>;
type ChangeRow = Prisma.VehicleChangeGetPayload<{
  select: typeof changeSelect;
}>;

/** The change item the changes route and the truck history share (spec 0020, AC-9). */
function presentChange({ repairTicket, ...row }: ChangeRow) {
  return { ...row, ticket: repairTicket };
}

/** The row the Settings section shows (spec 0016, AC-21); every vehicle endpoint answers with it (spec 0020, AC-8). */
function present(row: Row) {
  return {
    id: row.id,
    plateNumber: row.plateNumber,
    model: row.model,
    make: row.make,
    truckSizeCategory: row.truckSizeCategory,
    status: row.status,
    type: row.vehicleType,
    garage: row.garage,
    // Spec 0029, AC-4: when the fleet sync last wrote this truck ("Managed in VMMS")
    syncedAt: row.syncedAt,
    updatedAt: row.updatedAt,
    openTicket: row.repairTickets[0] ?? null,
  };
}

@Injectable()
export class VehiclesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Every active truck linked to VMMS, by plate (spec 0029, AC-4). */
  async list() {
    const rows = await this.prisma.vehicle.findMany({
      where: { isActive: true, deletedAt: null, vmmsVehicleId: { not: null } },
      select: rowSelect,
      orderBy: { plateNumber: 'asc' },
    });
    return rows.map(present);
  }

  /**
   * Spec 0020, AC-9: a truck's status and type history, newest first, keyset paged on
   * (createdAt, id) like the audit timeline. One extra row says whether an older page exists.
   */
  async changes(id: string, query: VehicleChangesQueryDto) {
    const vehicle = await this.prisma.vehicle.findFirst({
      where: { id, isActive: true, deletedAt: null },
      select: { id: true },
    });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    const limit = query.limit ?? VEHICLE_CHANGES_PAGE;
    const filters: Prisma.VehicleChangeWhereInput[] = [{ vehicleId: id }];
    if (query.cursor) filters.push(olderThan(decodeCursor(query.cursor)));

    const rows = await this.prisma.vehicleChange.findMany({
      where: { AND: filters },
      select: changeSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      items: page.map(presentChange),
      nextCursor:
        rows.length > limit ? encodeCursor(page[page.length - 1]) : null,
    };
  }

  /**
   * Spec 0036, AC-8 to AC-12: a truck's tickets, newest first, plus its availability changes
   * with `view=all`. ticket.view_all and vehicle.manage holders read every truck in full. A
   * mechanic reads only a truck with an open ticket assigned to them, repairs only, with no
   * names and no costs; anyone else gets 404, so the route never lists trucks. Any vehicle id
   * that exists works, inactive or deleted trucks included.
   */
  async history(
    id: string,
    query: VehicleHistoryQueryDto,
    ability: AppAbility,
    userId: string,
  ) {
    const notFound = new NotFoundException('Vehicle not found');
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id },
      select: { id: true, garageId: true },
    });
    if (!vehicle) throw notFound;

    const full =
      ability.can('ticket.view_all', 'Permission') ||
      ability.can('vehicle.manage', 'Permission');
    // Spec 0046, AC-23: a limited person opens a truck whose home garage is theirs, or that has
    // a ticket they may read, unless they hold vehicle.manage. Other garages' rows stay terse
    const garages = garagesOf(ability);
    if (
      full &&
      garages !== null &&
      !ability.can('vehicle.manage', 'Permission') &&
      !(vehicle.garageId && garages.includes(vehicle.garageId))
    ) {
      const scope = readableTickets(ability);
      const readable = scope
        ? await this.prisma.repairTicket.findFirst({
            where: { AND: [scope, { vehicleId: id }] },
            select: { id: true },
          })
        : null;
      if (!readable) throw notFound;
    }
    if (!full) {
      if (!ability.can('ticket.view', 'Permission')) throw notFound;
      const assigned = await this.prisma.repairTicket.findFirst({
        where: {
          vehicleId: id,
          repairStatus: { in: OPEN_STATUSES },
          assignments: { some: { mechanic: { is: { authUserId: userId } } } },
        },
        select: { id: true },
      });
      if (!assigned) throw notFound;
    }

    const view = full ? (query.view ?? 'repairs') : 'repairs';
    const limit = query.limit ?? VEHICLE_HISTORY_PAGE;
    const cursor = query.cursor ? decodeHistoryCursor(query.cursor) : null;
    const order = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

    const [tickets, changes] = await Promise.all([
      this.prisma.repairTicket.findMany({
        where: {
          AND: [
            { vehicleId: id },
            ...(cursor ? [afterCursor('ticket', cursor)] : []),
          ],
        },
        select: historyTicketSelect,
        orderBy: order,
        take: limit + 1,
      }),
      view === 'all'
        ? this.prisma.vehicleChange.findMany({
            where: {
              AND: [
                { vehicleId: id },
                ...(cursor ? [afterCursor('change', cursor)] : []),
              ],
            },
            select: changeSelect,
            orderBy: order,
            take: limit + 1,
          })
        : Promise.resolve([] as ChangeRow[]),
    ]);

    type Entry = HistoryCursor &
      ({ ticket: HistoryTicketRow } | { change: ChangeRow });
    const { page, nextCursor } = mergeHistory<Entry>(
      [
        tickets.map((t) => ({
          at: t.createdAt,
          kind: 'ticket' as const,
          id: t.id,
          ticket: t,
        })),
        changes.map((c) => ({
          at: c.createdAt,
          kind: 'change' as const,
          id: c.id,
          change: c,
        })),
      ],
      limit,
    );

    // AC-11 and AC-12: Show timeline and Open ticket only on tickets the caller may read
    const pageTicketIds = page.flatMap((e) => ('ticket' in e ? [e.id] : []));
    const scope = readableTickets(ability);
    const openable = new Set(
      scope && pageTicketIds.length > 0
        ? (
            await this.prisma.repairTicket.findMany({
              where: { AND: [scope, { id: { in: pageTicketIds } }] },
              select: { id: true },
            })
          ).map((t) => t.id)
        : [],
    );
    const costs = full && canViewCosts(ability);

    return {
      data: page.map((entry) =>
        'ticket' in entry
          ? {
              kind: 'ticket' as const,
              at: entry.at.toISOString(),
              // Spec 0046, AC-23: names and costs only on rows a limited person may read
              ticket: this.historyTicket(
                entry.ticket,
                full && (garages === null || openable.has(entry.id)),
                costs && (garages === null || openable.has(entry.id)),
                openable.has(entry.id),
              ),
            }
          : {
              kind: 'change' as const,
              at: entry.at.toISOString(),
              change: presentChange(entry.change),
            },
      ),
      nextCursor,
    };
  }

  /** AC-9 and AC-12: names and the total only for full readers, the total only with costs. */
  private historyTicket(
    t: HistoryTicketRow,
    full: boolean,
    costs: boolean,
    canOpen: boolean,
  ) {
    return {
      id: t.id,
      repairNumber: t.repairNumber,
      status: t.repairStatus,
      createdAt: t.createdAt.toISOString(),
      closedAt: t.closedAt?.toISOString() ?? null,
      garageName: t.garage.name,
      isRepeatRepair: t.isRepeatRepair,
      issues: t.issues.map((i) => ({
        description: i.description,
        categoryName: i.category?.name ?? null,
        resolutionNote: i.resolutionNote,
      })),
      ...(full && {
        mechanicNames: t.assignments.map((a) => a.mechanic.name),
      }),
      ...(costs && {
        totalCost: t.totalCost == null ? null : Number(t.totalCost),
      }),
      canOpen,
    };
  }
}
