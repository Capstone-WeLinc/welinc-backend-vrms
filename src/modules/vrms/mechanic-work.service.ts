import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { OutsourcedJobState, Prisma, RepairStatus } from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import type { AuthUser } from '../../auth/account-check';
import {
  SYSTEM_ACTOR,
  auditData,
  leaveReasonOf,
  mechanicGarageEvent,
  mechanicUnassignedEvent,
  stampedAt,
  type AuditChange,
  type LeaveReason,
  type RowActor,
} from './audit-events';
import {
  permanentRoles,
  type DirectoryUser,
} from './directory/auth-directory.client';
import { MechanicRoster } from './mechanic-roster.service';
import { OPEN_STATUSES, RELEASABLE_STATUSES } from './ticket-statuses';
import { applyStatusMove } from './apply-status-move';
import { closeWaitingTransfer } from './transfers/close-waiting-transfer';
import { findMove } from './ticket-transitions';
import { openStatusRank, workloadOf, type Workload } from './mechanic-workload';
import { endClocks } from './time-log/clock-writes';
import { isLate, openHoldLateSelect } from './is-late';
import { makeModel } from './vehicle-model';

/** Spec 0050: what isLate needs from a ticket, the active outside jobs only. */
const LATE_JOBS = {
  where: { state: OutsourcedJobState.AT_SHOP },
  select: { state: true, expectedAt: true },
} as const;

/** M2: the last mechanic removed sends an Assigned ticket back to Open (spec 0014). */
const UNASSIGN_RELEASE = findMove(RepairStatus.ASSIGNED, RepairStatus.OPEN)!;

// Spec 0011, AC-32 and AC-33: what a person still holds when they leave VRMS, and how an Admin
// moves it back to the queue.

export type ReleaseReason = LeaveReason;

/**
 * Spec 0046, AC-16: a caller limited to some garages. They read their garages' tickets plus the
 * ones they are assigned to; every other open ticket is counted in `elsewhere`, never shown.
 */
export type GarageViewer = { garages: readonly string[]; userId: string };

/** The open tickets a limited viewer is assigned to, for the "plus their own" half of the read rule. */
async function viewerOwnTickets(
  prisma: PrismaService,
  viewer: GarageViewer,
): Promise<Set<string>> {
  const rows = await prisma.ticketAssignment.findMany({
    where: {
      mechanic: { authUserId: viewer.userId },
      repairTicket: { repairStatus: { in: OPEN_STATUSES } },
    },
    select: { repairTicketId: true },
  });
  return new Set(rows.map((r) => r.repairTicketId));
}

/** One row of a person's open tickets on the Users page (feature 57). */
export type OpenTicket = {
  id: string;
  repairNumber: string;
  repairStatus: RepairStatus;
  /** Sent back as lastUpdatedAt on unassign or reassign, for the stale check. */
  updatedAt: string;
  plateNumber: string;
  /** Spec 0040: the ticket's garage, so Reassign lists its crew first. */
  garageName: string;
  mechanics: { id: string; name: string }[];
  /** Spec 0050, AC-26: the first issue's description (by createdAt, then id); null with no issue. */
  work: string | null;
  issueCount: number;
  /** Make and model as people read it (makeModel), or null when the truck has no model. */
  vehicleModel: string | null;
  dueAt: string | null;
  /** isLate: open past due or a late outside job; On hold only past its hold date (spec 0049), Pending approval never. */
  overdue: boolean;
  /** So Reassign lists the ticket's garage first. */
  garageId: string;
};

/**
 * Spec 0050, AC-26: the In progress ticket the person is on now, from readable tickets only:
 * the running timer's ticket and start, else the latest of status change and their assignment.
 */
export type CurrentJob = {
  ticketId: string;
  repairNumber: string;
  plateNumber: string;
  since: string;
};

/** One person on the Chief dashboard's Team section (spec 0022, AC-2). */
export type RosterRow = {
  authUserId: string;
  /** The mechanics.id that ticket assignments use, so the Team section joins on it, never the name. */
  mechanicId: string;
  name: string;
  email: string | null;
  /** Their VRMS role code (built in or custom); the label comes from welinc-auth's catalog. */
  role: string | null;
  /** Suite spec 0018 child 0002, AC-34: holds ticket.verify (was role = CHIEF_MECHANIC). */
  isLead: boolean;
  /** Child 0002, AC-33: holds ticket.assignable, so the assign pickers offer them. */
  assignable: boolean;
  isActive: boolean;
  /** Spec 0040: the home garage, or null. */
  garage: { id: string; name: string } | null;
  /** Spec 0046, AC-16: open tickets the caller can't read ("1 at another garage"); 0 when unlimited. */
  elsewhere: number;
} & Workload;

/** Suite spec 0013, AC-32: how far back the Chief's released notice looks, and its row cap. */
const RELEASE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const RELEASE_LIMIT = 50;

/** One ticket the directory feed released because its mechanic left (suite spec 0013, AC-32). */
export type ReleasedTicket = {
  /** The audit row id: a ticket released from two people has two rows. */
  id: string;
  ticketId: string;
  repairNumber: string;
  /** The ticket's status now, so the notice can say whether it still waits on someone. */
  repairStatus: RepairStatus;
  plateNumber: string;
  /** The name the row recorded; "Deleted user" after an erasure. */
  person: string | null;
  reason: LeaveReason | null;
  releasedAt: string;
};

@Injectable()
export class MechanicWorkService {
  private readonly logger = new Logger(MechanicWorkService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly roster: MechanicRoster,
  ) {}

  /** Open tickets assigned to that person, by status, with every open status present (zeros included). */
  async openWork(authUserId: string) {
    const byStatus = Object.fromEntries(
      OPEN_STATUSES.map((s) => [s, 0]),
    ) as Record<string, number>;
    const groups = await this.prisma.repairTicket.groupBy({
      by: ['repairStatus'],
      where: {
        repairStatus: { in: OPEN_STATUSES },
        assignments: { some: { mechanic: { authUserId } } },
      },
      _count: { _all: true },
    });
    let total = 0;
    for (const g of groups) {
      byStatus[g.repairStatus] = g._count._all;
      total += g._count._all;
    }
    return { total, byStatus };
  }

  /**
   * Spec 0040, AC-4: set or clear a mechanic's home garage, with an audit row. The same garage
   * again changes nothing and writes none.
   */
  async setGarage(authUserId: string, garageId: string | null, user: AuthUser) {
    const mechanic = await this.prisma.mechanic.findUnique({
      where: { authUserId },
      select: {
        id: true,
        name: true,
        garage: { select: { id: true, name: true } },
      },
    });
    if (!mechanic) throw new NotFoundException('Mechanic not found');
    if ((mechanic.garage?.id ?? null) === garageId) {
      return { garage: mechanic.garage };
    }
    const garage = garageId
      ? await this.prisma.garage.findFirst({
          where: { id: garageId, isActive: true, deletedAt: null },
          select: { id: true, name: true },
        })
      : null;
    if (garageId && !garage) {
      throw new BadRequestException('That garage is no longer available.');
    }
    await this.prisma.$transaction([
      this.prisma.mechanic.update({
        where: { id: mechanic.id },
        data: { garageId },
      }),
      this.prisma.auditLog.create({
        data: auditData(
          user,
          mechanicGarageEvent(
            mechanic.name,
            mechanic.garage?.name ?? null,
            garage?.name ?? null,
          ),
          new Date(),
        ),
      }),
    ]);
    return { garage };
  }

  /**
   * Every roster row with the statuses of its open assignments, one entry per assignment. Spec
   * 0046, AC-16: for a limited viewer the workload counts only tickets they can read, the rest is
   * `elsewhere`, and `inScope` says whether the person belongs to one of the viewer's garages
   * (home there, no home garage, or on one of its open tickets).
   */
  private async rosterWithOpenStatuses(
    viewer?: GarageViewer,
    now = new Date(),
  ) {
    const own = viewer
      ? await viewerOwnTickets(this.prisma, viewer)
      : new Set<string>();
    const rows = await this.prisma.mechanic.findMany({
      select: {
        id: true,
        authUserId: true,
        name: true,
        email: true,
        isActive: true,
        role: true,
        isLead: true,
        assignable: true,
        garage: { select: { id: true, name: true } },
        assignments: {
          where: { repairTicket: { repairStatus: { in: OPEN_STATUSES } } },
          select: {
            repairTicket: {
              select: {
                id: true,
                repairStatus: true,
                garageId: true,
                // Spec 0050, AC-25: overdue by isLate
                dueAt: true,
                outsourcedJobs: LATE_JOBS,
                holds: openHoldLateSelect,
              },
            },
          },
        },
      },
    });
    return rows.map(({ assignments, ...row }) => {
      const tickets = assignments.map((a) => a.repairTicket);
      if (!viewer) {
        return {
          ...row,
          ...workloadOf(tickets.map((t) => t.repairStatus)),
          overdue: tickets.filter((t) => isLate(t, now)).length,
          elsewhere: 0,
          inScope: true,
        };
      }
      const inGarages = (t: { garageId: string }) =>
        viewer.garages.includes(t.garageId);
      const readable = tickets.filter((t) => inGarages(t) || own.has(t.id));
      return {
        ...row,
        ...workloadOf(readable.map((t) => t.repairStatus)),
        overdue: readable.filter((t) => isLate(t, now)).length,
        elsewhere: tickets.length - readable.length,
        inScope:
          row.garage === null ||
          viewer.garages.includes(row.garage.id) ||
          tickets.some(inGarages),
      };
    });
  }

  /**
   * Feature 57: every mechanic's open work, keyed by welinc-auth user id, for the Users page.
   * Inactive rows are included: a person who left can still hold tickets an Admin kept.
   */
  async workload(viewer?: GarageViewer, now = new Date()) {
    const rows = await this.rosterWithOpenStatuses(viewer, now);
    return rows.map(
      ({
        authUserId,
        total,
        byStatus,
        occupied,
        assignable,
        garage,
        elsewhere,
        overdue,
        isLead,
      }) => ({
        authUserId,
        // Spec 0040: the home garage the Users page shows and sets
        garage,
        total,
        byStatus,
        occupied,
        // Suite spec 0018 child 0002, AC-33: false for someone who lost ticket.assignable
        assignable,
        // Spec 0046, AC-16: open tickets the caller can't read
        elsewhere,
        // Spec 0050, AC-25: readable open tickets late by isLate
        overdue,
        // Spec 0050, AC-20: holds ticket.verify (the roster sync sets it), so the dialog shows a crew
        isLead,
      }),
    );
  }

  /**
   * Spec 0022, AC-2: the Team section's roster. Every active person, plus an inactive one who
   * still holds an open ticket. Occupied comes from isOccupied through workloadOf.
   */
  async listRoster(viewer?: GarageViewer): Promise<RosterRow[]> {
    const rows = await this.rosterWithOpenStatuses(viewer);
    return (
      rows
        // Spec 0046, AC-16: a limited viewer's Team is their garages' people
        .filter((r) => r.inScope && (r.isActive || r.total + r.elsewhere > 0))
        .map((r) => ({
          authUserId: r.authUserId,
          mechanicId: r.id,
          name: r.name,
          email: r.email,
          role: r.role,
          isLead: r.isLead,
          assignable: r.assignable,
          isActive: r.isActive,
          garage: r.garage,
          occupied: r.occupied,
          total: r.total,
          byStatus: r.byStatus,
          elsewhere: r.elsewhere,
        }))
    );
  }

  /**
   * Feature 57: the person's open tickets with every mechanic on each, so the Users page can
   * unassign or reassign through PUT /vrms/repairs/:id/assignments with the stale check. Spec
   * 0050, AC-26: each ticket's work, truck and due state, sorted overdue first, then by due date
   * (none last), then workflow order, then ticket number; plus `current` and `lastJobDoneAt`.
   */
  async openTickets(
    authUserId: string,
    viewer?: GarageViewer,
    now = new Date(),
  ): Promise<{
    mechanicId: string | null;
    tickets: OpenTicket[];
    /** Spec 0046, AC-16: the person's open tickets the caller can't read, as a count. */
    elsewhere: number;
    current: CurrentJob | null;
    /** Their newest own move to For verification, ISO; null when none. */
    lastJobDoneAt: string | null;
  }> {
    const mechanic = await this.prisma.mechanic.findUnique({
      where: { authUserId },
      select: { id: true },
    });
    if (!mechanic) {
      return {
        mechanicId: null,
        tickets: [],
        elsewhere: 0,
        current: null,
        lastJobDoneAt: null,
      };
    }

    const own = viewer
      ? await viewerOwnTickets(this.prisma, viewer)
      : new Set<string>();
    const [all, timer, lastDone] = await Promise.all([
      this.prisma.repairTicket.findMany({
        where: {
          repairStatus: { in: OPEN_STATUSES },
          assignments: { some: { mechanicId: mechanic.id } },
        },
        select: {
          id: true,
          repairNumber: true,
          repairStatus: true,
          updatedAt: true,
          statusChangedAt: true,
          garageId: true,
          dueAt: true,
          outsourcedJobs: LATE_JOBS,
          holds: openHoldLateSelect,
          vehicle: { select: { plateNumber: true, make: true, model: true } },
          garage: { select: { name: true } },
          issues: {
            select: { description: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: 1,
          },
          _count: { select: { issues: true } },
          assignments: {
            select: {
              assignedAt: true,
              mechanic: { select: { id: true, name: true } },
            },
          },
        },
      }),
      // Spec 0039: their running timer, newest start first
      this.prisma.timeEntry.findFirst({
        where: { mechanicId: mechanic.id, endedAt: null, removedAt: null },
        orderBy: { startedAt: 'desc' },
        select: { repairTicketId: true, startedAt: true },
      }),
      // Only their own audit rows, no row window: a jsonb @> on the statusEvent shape
      this.prisma.auditLog.findFirst({
        where: {
          actorUserId: authUserId,
          action: 'STATUS_CHANGE',
          changes: {
            array_contains: [
              { field: 'repairStatus', after: RepairStatus.FOR_VERIFICATION },
            ],
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { createdAt: true },
      }),
    ]);
    const readable = viewer
      ? all.filter((t) => viewer.garages.includes(t.garageId) || own.has(t.id))
      : all;

    const tickets = readable
      .map((t) => ({
        id: t.id,
        repairNumber: t.repairNumber,
        repairStatus: t.repairStatus,
        updatedAt: t.updatedAt.toISOString(),
        plateNumber: t.vehicle.plateNumber,
        garageName: t.garage.name,
        mechanics: t.assignments.map((a) => a.mechanic),
        work: t.issues[0]?.description ?? null,
        issueCount: t._count.issues,
        vehicleModel: t.vehicle.model
          ? makeModel(t.vehicle.make, t.vehicle.model)
          : null,
        dueAt: t.dueAt?.toISOString() ?? null,
        overdue: isLate(t, now),
        garageId: t.garageId,
      }))
      .sort(compareOpenTickets);

    return {
      mechanicId: mechanic.id,
      elsewhere: all.length - readable.length,
      tickets,
      current: currentJob(readable, mechanic.id, timer),
      lastJobDoneAt: lastDone?.createdAt.toISOString() ?? null,
    };
  }

  /**
   * Suite spec 0013, AC-32: tickets the directory feed released in the last 7 days, newest first.
   * Only rows the feed wrote (actor role SYSTEM); an Admin's own release names the Admin and is
   * left out. The person and reason come from the row itself, so they survive the person's erasure
   * as "Deleted user".
   */
  async recentReleases(
    now = new Date(),
    readable?: Prisma.RepairTicketWhereInput | null,
  ): Promise<ReleasedTicket[]> {
    // Spec 0046, Coverage: a limited caller sees releases of tickets they may read
    if (readable === null) return [];
    const rows = await this.prisma.auditLog.findMany({
      where: {
        ...(readable ? { repairTicket: readable } : {}),
        action: 'MECHANIC_UNASSIGNED',
        actorRole: 'SYSTEM',
        createdAt: { gte: new Date(now.getTime() - RELEASE_WINDOW_MS) },
      },
      select: {
        id: true,
        changes: true,
        note: true,
        createdAt: true,
        repairTicket: {
          select: {
            id: true,
            repairNumber: true,
            repairStatus: true,
            vehicle: { select: { plateNumber: true } },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: RELEASE_LIMIT,
    });
    // Every release row is about a ticket; only referral and delivery rows carry none (spec 0029)
    return rows.flatMap((row) => {
      const ticket = row.repairTicket;
      if (!ticket) return [];
      const changes = (row.changes ?? []) as AuditChange[];
      return {
        id: row.id,
        ticketId: ticket.id,
        repairNumber: ticket.repairNumber,
        repairStatus: ticket.repairStatus,
        plateNumber: ticket.vehicle.plateNumber,
        person: changes.find((c) => c.field === 'mechanic')?.before ?? null,
        reason: leaveReasonOf(row.note),
        releasedAt: row.createdAt.toISOString(),
      };
    });
  }

  async release(authUserId: string, reason: ReleaseReason, user: AuthUser) {
    const mechanic = await this.roster.refreshOne(authUserId);
    if (!mechanic) throw new NotFoundException('Mechanic not found');
    if (mechanic.stillActive) {
      throw new ConflictException('They still have access to VRMS.');
    }

    // Suite spec 0012, AC-24: the feed usually got there first, so this often answers 0
    const result = await this.prisma.$transaction((tx) =>
      releaseInTx(tx, mechanic.mechanicId, reason, user, new Date()),
    );

    this.logger.log(
      `Released ${result.released} tickets from ${authUserId} (${reason}) by ${user.email}`,
    );
    return result;
  }
}

/** Spec 0050, AC-26: overdue first, then due date (none last), workflow order, ticket number. */
export function compareOpenTickets(
  a: Pick<OpenTicket, 'overdue' | 'dueAt' | 'repairStatus' | 'repairNumber'>,
  b: Pick<OpenTicket, 'overdue' | 'dueAt' | 'repairStatus' | 'repairNumber'>,
): number {
  if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
  if (a.dueAt !== b.dueAt) {
    if (a.dueAt === null) return 1;
    if (b.dueAt === null) return -1;
    // ISO strings in UTC compare in time order
    return a.dueAt < b.dueAt ? -1 : 1;
  }
  const rank = openStatusRank(a.repairStatus) - openStatusRank(b.repairStatus);
  if (rank !== 0) return rank;
  return a.repairNumber.localeCompare(b.repairNumber);
}

/**
 * Spec 0050, Value sourcing: the running timer's ticket when it is one of their readable In
 * progress tickets, else the readable In progress ticket with the latest of its status change and
 * their own assignment, else null.
 */
export function currentJob(
  readable: readonly {
    id: string;
    repairNumber: string;
    repairStatus: RepairStatus;
    statusChangedAt: Date;
    vehicle: { plateNumber: string };
    assignments: readonly { assignedAt: Date; mechanic: { id: string } }[];
  }[],
  mechanicId: string,
  timer: { repairTicketId: string; startedAt: Date } | null,
): CurrentJob | null {
  const working = readable.filter(
    (t) => t.repairStatus === RepairStatus.IN_PROGRESS,
  );
  const job = (t: (typeof working)[number], since: Date): CurrentJob => ({
    ticketId: t.id,
    repairNumber: t.repairNumber,
    plateNumber: t.vehicle.plateNumber,
    since: since.toISOString(),
  });
  const timed = timer && working.find((t) => t.id === timer.repairTicketId);
  if (timed) return job(timed, timer.startedAt);
  let best: { ticket: (typeof working)[number]; at: Date } | null = null;
  for (const t of working) {
    const assignedAt = t.assignments.find(
      (a) => a.mechanic.id === mechanicId,
    )?.assignedAt;
    const at =
      assignedAt && assignedAt > t.statusChangedAt
        ? assignedAt
        : t.statusChangedAt;
    if (!best || at > best.at) best = { ticket: t, at };
  }
  return best ? job(best.ticket, best.at) : null;
}

/**
 * What a release did: tickets left, tickets back to Open, and per garage how many and one of
 * them (the deleted account notification names the count and links a ticket).
 */
export type ReleaseResult = {
  released: number;
  reopened: number;
  garages: Record<string, { count: number; ticketId: string }>;
};

/** Why a person's tickets go back, read from a directory snapshot, first match wins (AC-24). */
export function leaveReason(user: DirectoryUser): ReleaseReason | null {
  if (user.deleted) return 'DELETED';
  if (!user.isActive) return 'DEACTIVATED';
  // Suite spec 0018 child 0002, AC-33: losing ticket.assignable keeps their open tickets; only
  // leaving VRMS altogether (no permanent VRMS role) releases them
  return permanentRoles(user).length > 0 ? null : 'ROLE_REMOVED';
}

/**
 * Suite spec 0012, AC-24: after the roster takes a directory change, a person who is deleted,
 * inactive or without any VRMS role leaves every ticket in a releasable status, inside
 * the same transaction as the cursor. Keys on the snapshot's state, never the change type, so a
 * replay changes nothing more. No mechanics row: nothing to release.
 */
export async function releaseLeaver(
  tx: Prisma.TransactionClient,
  user: DirectoryUser,
  now = new Date(),
): Promise<ReleaseResult> {
  const reason = leaveReason(user);
  if (!reason) return { released: 0, reopened: 0, garages: {} };
  const row = await tx.mechanic.findUnique({
    where: { authUserId: user.id },
    select: { id: true },
  });
  if (!row) return { released: 0, reopened: 0, garages: {} };
  return releaseInTx(tx, row.id, reason, SYSTEM_ACTOR, now);
}

/**
 * The body of a release, inside the caller's transaction: the person leaves every ticket in
 * RELEASABLE_STATUSES, one MECHANIC_UNASSIGNED row each, and an Assigned ticket left with no
 * mechanic goes back to Open (spec 0011, AC-33; suite spec 0012, AC-24).
 */
export async function releaseInTx(
  tx: Prisma.TransactionClient,
  mechanicId: string,
  reason: ReleaseReason,
  actor: RowActor,
  now: Date,
): Promise<ReleaseResult> {
  const person = await tx.mechanic.findUniqueOrThrow({
    where: { id: mechanicId },
    select: { id: true, name: true },
  });
  const tickets = await tx.repairTicket.findMany({
    where: {
      repairStatus: { in: RELEASABLE_STATUSES },
      assignments: { some: { mechanicId: person.id } },
    },
    select: {
      id: true,
      repairStatus: true,
      updatedAt: true,
      vehicleId: true,
      garageId: true,
      _count: { select: { assignments: true } },
    },
  });

  let released = 0;
  let reopened = 0;
  const garages: ReleaseResult['garages'] = {};
  for (const t of tickets) {
    // Spec 0034: the ticket row first, the order a transfer decision locks in, so the request
    // closed below can't deadlock with one
    await tx.$queryRaw`SELECT 1 FROM repair_tickets WHERE id = ${t.id}::uuid FOR UPDATE`;
    const { count } = await tx.ticketAssignment.deleteMany({
      where: { repairTicketId: t.id, mechanicId: person.id },
    });
    if (count === 0) continue;
    // Spec 0039, AC-8
    await endClocks(
      tx,
      { repairTicketId: t.id, mechanicId: { in: [person.id] } },
      'UNASSIGNED',
      now,
    );
    // Spec 0034, AC-8: the released person's waiting transfer request ends too, before an M2
    // move would close it as a status change
    await closeWaitingTransfer(
      tx,
      t.id,
      'REQUESTER_REMOVED',
      stampedAt(now, 1),
      [person.id],
    );
    const goesBack =
      t.repairStatus === RepairStatus.ASSIGNED && t._count.assignments <= 1;
    const event = mechanicUnassignedEvent(person.name, reason, goesBack);
    if (goesBack) {
      // M2 through the one status helper; its MECHANIC_UNASSIGNED row already records the
      // status change, so no STATUS_CHANGE row is added (spec 0014, AC-1)
      await applyStatusMove(tx, t, UNASSIGN_RELEASE, actor, null, now, {
        audit: event,
      });
    } else {
      await tx.repairTicket.update({
        where: { id: t.id },
        data: { lastActivityAt: now },
      });
      await tx.auditLog.create({
        data: { repairTicketId: t.id, ...auditData(actor, event, now) },
      });
    }
    released++;
    if (goesBack) reopened++;
    const garage = (garages[t.garageId] ??= { count: 0, ticketId: t.id });
    garage.count += 1;
  }
  return { released, reopened, garages };
}
