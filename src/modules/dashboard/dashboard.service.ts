import { subject } from '@casl/ability';
import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import {
  HoldDecision,
  KnowledgeEntryStatus,
  OfferOutcome,
  OutsourcedJobState,
  Prisma,
  RepairStatus,
  type RepairTicket,
  type TicketHold,
  type TransferRequest,
} from '@prisma/client';
import {
  garagesOf,
  type AppAbility,
} from '../../auth/permissions/ability.factory';
import { SettingsService } from '../../settings/settings.service';
import { PrismaService } from '../../shared/prisma.service';
import { modelKey } from '../knowledge/knowledge-content';
import {
  lastRejectionFrom,
  readChanges,
  REJECTION_SCAN_ROWS,
} from '../vrms/audit-events';
import {
  isLate,
  LATE_OPEN_STATUSES,
  lateShopJob,
  openHoldLateSelect,
} from '../vrms/is-late';
import {
  holdConfirmOverdue,
  holdIsLate,
  holdTooLong,
} from '../vrms/holds/hold-rules';
import { hasCosts } from '../vrms/repairs.service';
import {
  atGarage,
  inCallerGarages,
  pickedGarages,
  readableTickets,
} from '../vrms/ticket-access';
import { issueText } from '../vrms/ticket-inputs';
import { OPEN_STATUSES, RELEASABLE_STATUSES } from '../vrms/ticket-statuses';
import { secondsBetween } from '../vrms/time-log/time-rules';
import {
  bmsNeedYouText,
  buildSectionsInParallel,
  FREE_BLOCKING_STATUSES,
  handoffNeedYouText,
  holdToConfirmNeedYouText,
  holdTooLongNeedYouText,
  isMechanicFree,
  manilaLastDays,
  manilaMonthBounds,
  manilaWeekBounds,
  noMechanicNeedYouText,
  noMechanicStartedNeedYouText,
  personInitials,
  partsLateNeedYouText,
  pickAndSortNeedYou,
  selectSections,
  shopQuoteNeedYouText,
  signoffNeedYouText,
  vmmsNeedYouText,
  type NeedYouCandidate,
} from './dashboard.helpers';
import type {
  ChartSection,
  DashboardGarage,
  DashboardResponse,
  DashboardSections,
  MyWorkGuide,
  MyWorkOnNow,
  MyWorkOpenGroup,
  MyWorkOpenTruck,
  MyWorkSection,
  NeedYouSection,
  PulseGarageBar,
  PulseGarageBreakdown,
  PulseSection,
  PulseStatus,
  PulseYoursPart,
  TeamPerson,
  TeamPersonState,
  TeamSection,
} from './dashboard.types';

type ResolvedScope = {
  garage: DashboardGarage | null;
  scopeGarages: DashboardGarage[];
  unlimited: boolean;
  noGaragePicker: boolean;
};

function throwOtherGarage(): never {
  throw new ForbiddenException({
    statusCode: 403,
    code: 'OTHER_GARAGE',
    message: "You don't handle this garage.",
  });
}

function emptyBreakdown(): PulseGarageBreakdown {
  return {
    late: {
      OPEN: 0,
      ASSIGNED: 0,
      IN_PROGRESS: 0,
      ON_HOLD: 0,
      FOR_VERIFICATION: 0,
      OUTSOURCED: 0,
    },
    waiting: { OPEN: 0, ASSIGNED: 0 },
    working: { IN_PROGRESS: 0, ON_HOLD: 0, OUTSOURCED: 0 },
    signoff: { FOR_VERIFICATION: 0 },
  };
}

const OPEN_GROUP_RANK: Record<MyWorkOpenGroup, number> = {
  sentBack: 0,
  inProgress: 1,
  onHold: 2,
  notStarted: 3,
};

const TEAM_STATE_RANK: Record<TeamPersonState, number> = {
  on: 0,
  trucks: 1,
  free: 2,
};

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  async getDashboard(
    sub: string,
    ability: AppAbility,
    garageId?: string,
    now = new Date(),
  ): Promise<DashboardResponse> {
    const scope = await this.resolveScope(ability, garageId);
    const viewAll = ability.can('ticket.view_all', 'Permission');
    const callerMechanic = viewAll
      ? null
      : await this.prisma.mechanic.findFirst({
          where: { authUserId: sub, isActive: true, assignable: true },
          select: { id: true },
        });

    const selected = selectSections(ability, {
      inRoster: callerMechanic !== null,
      hasSingleGarage: scope.garage !== null,
    });

    const builders: Partial<{
      [K in keyof DashboardSections]: () => Promise<
        Exclude<DashboardSections[K], { error: true } | undefined>
      >;
    }> = {};

    if (selected.pulse) {
      builders.pulse = () => this.buildPulse(scope, ability, now);
    }
    if (selected.chart) {
      builders.chart = () => this.buildChart(scope, now);
    }
    if (selected.needYou) {
      builders.needYou = () => this.buildNeedYou(ability, scope, now);
    }
    if (selected.team && scope.garage) {
      const pickedId = scope.garage.id;
      builders.team = () => this.buildTeam(sub, pickedId);
    }
    if (selected.myWork && callerMechanic) {
      const mechanicId = callerMechanic.id;
      builders.myWork = () => this.buildMyWork(mechanicId, ability, now);
    }

    const sections = await buildSectionsInParallel(
      builders,
      undefined,
      (section, err) => {
        this.logger.error(
          `Dashboard section ${section} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );

    return {
      generatedAt: now.toISOString(),
      garage: scope.garage,
      sections,
    };
  }

  private async resolveScope(
    ability: AppAbility,
    garageId: string | undefined,
  ): Promise<ResolvedScope> {
    const viewAll = ability.can('ticket.view_all', 'Permission');
    const garagesAll = ability.can('garages.all', 'Permission');
    const hasGaragePicker = viewAll || garagesAll;

    if (garageId !== undefined) {
      if (!hasGaragePicker) throwOtherGarage();
      const picked = pickedGarages(ability, garageId);
      if (picked !== null && picked.length === 0) throwOtherGarage();
      const found = await this.prisma.garage.findFirst({
        where: { id: garageId, isActive: true, deletedAt: null },
        select: { id: true, name: true },
      });
      if (!found) throwOtherGarage();
      return {
        garage: found,
        scopeGarages: [found],
        unlimited: false,
        noGaragePicker: false,
      };
    }

    if (!hasGaragePicker) {
      return {
        garage: null,
        scopeGarages: [],
        unlimited: false,
        noGaragePicker: true,
      };
    }

    const limitedIds = garagesOf(ability);
    if (limitedIds === null) {
      const garages = await this.prisma.garage.findMany({
        where: { isActive: true, deletedAt: null },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      });
      return {
        garage: null,
        scopeGarages: garages,
        unlimited: true,
        noGaragePicker: false,
      };
    }

    const garages =
      limitedIds.length === 0
        ? []
        : await this.prisma.garage.findMany({
            where: {
              id: { in: [...limitedIds] },
              isActive: true,
              deletedAt: null,
            },
            select: { id: true, name: true },
            orderBy: { name: 'asc' },
          });

    if (garages.length === 1) {
      return {
        garage: garages[0],
        scopeGarages: garages,
        unlimited: false,
        noGaragePicker: false,
      };
    }

    return {
      garage: null,
      scopeGarages: garages,
      unlimited: false,
      noGaragePicker: false,
    };
  }

  async buildPulse(
    scope: ResolvedScope,
    ability: AppAbility,
    now: Date,
  ): Promise<PulseSection> {
    if (scope.garage !== null) {
      const tickets = await this.prisma.repairTicket.findMany({
        where: {
          garageId: scope.garage.id,
          repairStatus: { in: LATE_OPEN_STATUSES },
        },
        select: {
          repairStatus: true,
          dueAt: true,
          _count: { select: { assignments: true } },
          outsourcedJobs: {
            where: { state: OutsourcedJobState.AT_SHOP },
            select: { state: true, expectedAt: true },
          },
          // Spec 0049, AC-14: On hold is late by its open hold
          holds: openHoldLateSelect,
        },
      });

      const parts = {
        noMechanic: 0,
        notStarted: 0,
        inRepair: 0,
        onHold: 0,
        signoff: 0,
        outside: 0,
      };
      let late = 0;

      for (const ticket of tickets) {
        if (isLate(ticket, now)) late += 1;
        // Work started and its last mechanic left: it needs someone, as Open does
        if (
          RELEASABLE_STATUSES.includes(ticket.repairStatus) &&
          ticket._count.assignments === 0
        ) {
          parts.noMechanic += 1;
          continue;
        }
        switch (ticket.repairStatus) {
          case RepairStatus.OPEN:
            parts.noMechanic += 1;
            break;
          case RepairStatus.ASSIGNED:
            parts.notStarted += 1;
            break;
          case RepairStatus.IN_PROGRESS:
            parts.inRepair += 1;
            break;
          case RepairStatus.ON_HOLD:
            parts.onHold += 1;
            break;
          case RepairStatus.FOR_VERIFICATION:
            parts.signoff += 1;
            break;
          case RepairStatus.OUTSOURCED:
            parts.outside += 1;
            break;
        }
      }

      const yours: PulseYoursPart[] = [];
      if (atGarage(ability, 'assign', scope.garage.id)) {
        yours.push('noMechanic');
      }
      if (atGarage(ability, 'verify', scope.garage.id)) {
        yours.push('signoff');
      }

      return {
        mode: 'garage',
        total: tickets.length,
        late,
        parts,
        yours,
      };
    }

    if (scope.scopeGarages.length === 0) {
      return { mode: 'garages', total: 0, garages: [] };
    }

    const garageIds = scope.scopeGarages.map((g) => g.id);
    const [tickets, roster] = await Promise.all([
      this.prisma.repairTicket.findMany({
        where: {
          garageId: { in: garageIds },
          repairStatus: { in: LATE_OPEN_STATUSES },
        },
        select: {
          garageId: true,
          repairStatus: true,
          dueAt: true,
          statusChangedAt: true,
          outsourcedJobs: {
            where: { state: OutsourcedJobState.AT_SHOP },
            select: { state: true, expectedAt: true },
          },
          holds: openHoldLateSelect,
        },
      }),
      this.prisma.mechanic.findMany({
        where: {
          isActive: true,
          assignable: true,
          garageId: { in: garageIds },
        },
        select: {
          garageId: true,
          assignments: {
            where: {
              repairTicket: {
                repairStatus: { in: [...FREE_BLOCKING_STATUSES] },
              },
            },
            select: {
              repairTicket: { select: { repairStatus: true } },
            },
          },
        },
      }),
    ]);

    const bars = new Map<
      string,
      PulseGarageBar & { oldestSignoffDate: Date | null }
    >();
    for (const g of scope.scopeGarages) {
      bars.set(g.id, {
        id: g.id,
        name: g.name,
        free: 0,
        size: 0,
        parts: { late: 0, waiting: 0, working: 0, signoff: 0 },
        breakdown: emptyBreakdown(),
        oldestSignoffAt: null,
        oldestSignoffDate: null,
      });
    }

    for (const m of roster) {
      if (!m.garageId) continue;
      const bar = bars.get(m.garageId);
      if (!bar) continue;
      bar.size += 1;
      const statuses = m.assignments.map((a) => a.repairTicket.repairStatus);
      if (isMechanicFree(statuses)) bar.free += 1;
    }

    for (const ticket of tickets) {
      const bar = bars.get(ticket.garageId);
      if (!bar) continue;
      const status = ticket.repairStatus as PulseStatus;
      if (isLate(ticket, now)) {
        bar.parts.late += 1;
        bar.breakdown.late[status] += 1;
        continue;
      }
      if (
        ticket.repairStatus === RepairStatus.OPEN ||
        ticket.repairStatus === RepairStatus.ASSIGNED
      ) {
        bar.parts.waiting += 1;
        bar.breakdown.waiting[ticket.repairStatus] += 1;
      } else if (
        ticket.repairStatus === RepairStatus.IN_PROGRESS ||
        ticket.repairStatus === RepairStatus.ON_HOLD ||
        ticket.repairStatus === RepairStatus.OUTSOURCED
      ) {
        bar.parts.working += 1;
        bar.breakdown.working[ticket.repairStatus] += 1;
      } else if (ticket.repairStatus === RepairStatus.FOR_VERIFICATION) {
        bar.parts.signoff += 1;
        bar.breakdown.signoff.FOR_VERIFICATION += 1;
        if (
          !bar.oldestSignoffDate ||
          ticket.statusChangedAt < bar.oldestSignoffDate
        ) {
          bar.oldestSignoffDate = ticket.statusChangedAt;
          bar.oldestSignoffAt = ticket.statusChangedAt.toISOString();
        }
      }
    }

    return {
      mode: 'garages',
      total: tickets.length,
      garages: scope.scopeGarages.map((g) => {
        const { oldestSignoffDate, ...bar } = bars.get(g.id)!;
        void oldestSignoffDate; // only used to pick the sign off wait, not sent
        return bar;
      }),
    };
  }

  async buildChart(scope: ResolvedScope, now: Date): Promise<ChartSection> {
    const { days, from, to } = manilaLastDays(now, 14);
    const garageIds = scope.scopeGarages.map((g) => g.id);
    if (garageIds.length === 0) {
      return {
        days: days.map((day) => ({ day, cameIn: 0, finished: 0 })),
      };
    }

    const rows = await this.prisma.$queryRaw<
      { day: string; cameIn: number; finished: number }[]
    >(Prisma.sql`
      SELECT day,
             SUM(came_in)::int AS "cameIn",
             SUM(finished)::int AS "finished"
        FROM (
          SELECT to_char(t.created_at AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD') AS day,
                 COUNT(*)::int AS came_in,
                 0::int AS finished
            FROM repair_tickets t
           WHERE t.garage_id = ANY(${garageIds}::uuid[])
             AND t.repair_status <> 'CANCELLED'
             AND t.created_at >= ${from}
             AND t.created_at < ${to}
           GROUP BY 1
          UNION ALL
          SELECT to_char(COALESCE(t.verified_at, t.closed_at) AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD') AS day,
                 0::int AS came_in,
                 COUNT(*)::int AS finished
            FROM repair_tickets t
           WHERE t.garage_id = ANY(${garageIds}::uuid[])
             AND t.repair_status = 'CLOSED'
             AND COALESCE(t.verified_at, t.closed_at) >= ${from}
             AND COALESCE(t.verified_at, t.closed_at) < ${to}
           GROUP BY 1
        ) daily
       GROUP BY day
    `);

    const byDay = new Map(rows.map((r) => [r.day, r]));
    return {
      days: days.map((day) => ({
        day,
        cameIn: byDay.get(day)?.cameIn ?? 0,
        finished: byDay.get(day)?.finished ?? 0,
      })),
    };
  }

  async buildNeedYou(
    ability: AppAbility,
    scope: ResolvedScope,
    now: Date,
  ): Promise<NeedYouSection> {
    const canViewAll = ability.can('ticket.view_all', 'Permission');
    const canRespond = ability.can('integration.respond', 'Permission');
    const canApprove = ability.can('ticket.outsource.approve', 'Permission');
    const canVerify = ability.can('ticket.verify', 'Permission');
    const canAssign = ability.can('ticket.assign', 'Permission');
    const canDecideHolds = ability.can('ticket.hold.approve', 'Permission');
    const holdConfirmHours = this.settings.get('tickets.hold_confirm_hours');
    const holdMaxDays = this.settings.get('tickets.hold_max_days');
    const holdsGaragesAll = ability.can('garages.all', 'Permission');

    const requireCosts = this.settings.get('tickets.require_costs_to_close');
    const signoffWaitMs =
      this.settings.get('dashboard.signoff_wait_hours') * 3_600_000;

    const readable = readableTickets(ability);
    const garageIds = scope.scopeGarages.map((g) => g.id);

    const canQueryTickets =
      readable !== null && (scope.noGaragePicker || garageIds.length > 0);
    const ticketWhere: Prisma.RepairTicketWhereInput = {
      AND: [
        ...(readable ? [readable] : []),
        ...(scope.noGaragePicker ? [] : [{ garageId: { in: garageIds } }]),
        { repairStatus: { in: OPEN_STATUSES } },
      ],
    };

    const canQueryReferrals =
      canRespond &&
      !scope.noGaragePicker &&
      (scope.unlimited || garageIds.length > 0);
    const referralWhere: Prisma.ReferralWhereInput = {
      status: 'WAITING',
      ...(scope.garage !== null
        ? { vehicle: { garageId: scope.garage.id } }
        : scope.unlimited
          ? {}
          : { vehicle: { garageId: { in: garageIds } } }),
    };

    const ticketsQuery = () =>
      this.prisma.repairTicket.findMany({
        where: ticketWhere,
        select: {
          id: true,
          repairStatus: true,
          vehicleId: true,
          garageId: true,
          dueAt: true,
          createdAt: true,
          statusChangedAt: true,
          partsCost: true,
          laborCost: true,
          totalCost: true,
          vehicle: { select: { plateNumber: true } },
          garage: { select: { name: true } },
          assignments: {
            orderBy: { assignedAt: 'asc' },
            select: {
              mechanic: {
                select: { authUserId: true, name: true },
              },
            },
          },
          repairParts: { select: { id: true }, take: 1 },
          outsourcedJobs: {
            where: {
              state: {
                in: [
                  OutsourcedJobState.AT_SHOP,
                  OutsourcedJobState.AWAITING_APPROVAL,
                ],
              },
            },
            select: {
              id: true,
              state: true,
              expectedAt: true,
              returnedAt: true,
              closeSubmittedAt: true,
              finalCost: true,
            },
          },
          expediteRequests: {
            where: { status: 'WAITING' },
            orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
            take: 1,
            select: { id: true, neededBy: true, receivedAt: true },
          },
          transferRequests: {
            where: { status: 'PENDING' },
            orderBy: { createdAt: 'asc' },
            take: 1,
            select: {
              id: true,
              requestedByUserId: true,
              requestedByName: true,
              createdAt: true,
              mechanic: { select: { name: true } },
            },
          },
          // Spec 0049, AC-21: the open hold and any hold nobody decided yet
          holds: {
            where: {
              OR: [{ endedAt: null }, { decision: HoldDecision.PENDING }],
            },
            orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              reasonName: true,
              startedAt: true,
              endedAt: true,
              expectedAt: true,
              decision: true,
              requestedByUserId: true,
              reason: { select: { code: true } },
            },
          },
        },
      });
    const [tickets, referrals] = await Promise.all([
      canQueryTickets
        ? ticketsQuery()
        : Promise.resolve([] as Awaited<ReturnType<typeof ticketsQuery>>),
      canQueryReferrals
        ? this.prisma.referral.findMany({
            where: referralWhere,
            orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              vehicleId: true,
              vehiclePlate: true,
              source: true,
              findings: true,
              receivedAt: true,
              vehicle: {
                select: {
                  plateNumber: true,
                  garageId: true,
                  garage: { select: { name: true } },
                  repairTickets: readable
                    ? {
                        where: {
                          AND: [
                            readable,
                            { repairStatus: { in: OPEN_STATUSES } },
                          ],
                        },
                        select: { id: true },
                        take: 1,
                      }
                    : false,
                },
              },
            },
          })
        : Promise.resolve([]),
    ]);

    const awaitingTicketIds = canApprove
      ? tickets
          .filter((t) =>
            t.outsourcedJobs.some(
              (j) => j.state === OutsourcedJobState.AWAITING_APPROVAL,
            ),
          )
          .map((t) => t.id)
      : [];

    const openUnassignedIds = canAssign
      ? tickets
          .filter(
            (t) =>
              t.repairStatus === RepairStatus.OPEN &&
              t.assignments.length === 0,
          )
          .map((t) => t.id)
      : [];

    const [quoteAuditRows, moveAuditRows] = await Promise.all([
      awaitingTicketIds.length > 0
        ? this.prisma.auditLog.findMany({
            where: {
              repairTicketId: { in: awaitingTicketIds },
              action: { in: ['OUTSOURCE_CLOSE_SUBMITTED', 'STATUS_CHANGE'] },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              repairTicketId: true,
              action: true,
              changes: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
      openUnassignedIds.length > 0
        ? this.prisma.auditLog.findMany({
            where: {
              repairTicketId: { in: openUnassignedIds },
              action: { in: ['GARAGE_CHANGE', 'ticket.moved_garage'] },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              repairTicketId: true,
              changes: true,
            },
          })
        : Promise.resolve([]),
    ]);

    const quoteAuditsByTicket = new Map<string, typeof quoteAuditRows>();
    for (const row of quoteAuditRows) {
      if (!row.repairTicketId) continue;
      const list = quoteAuditsByTicket.get(row.repairTicketId) ?? [];
      list.push(row);
      quoteAuditsByTicket.set(row.repairTicketId, list);
    }

    const movedFromByTicket = new Map<string, string>();
    for (const row of moveAuditRows) {
      if (!row.repairTicketId || movedFromByTicket.has(row.repairTicketId)) {
        continue;
      }
      const change = readChanges(row.changes).find(
        (c) => c.field === 'garage' || c.field === 'fromGarage',
      );
      if (typeof change?.before === 'string' && change.before.trim()) {
        movedFromByTicket.set(row.repairTicketId, change.before.trim());
      }
    }

    const candidates: NeedYouCandidate[] = [];
    const openTicketByVehicle = new Map<string, string>();

    for (const ticket of tickets) {
      openTicketByVehicle.set(ticket.vehicleId, ticket.id);
      const plate = ticket.vehicle.plateNumber;
      const garageName = ticket.garage.name;
      const ticketSubject = subject(
        'RepairTicket',
        ticket as unknown as RepairTicket,
      );

      const holds = Array.isArray(ticket.holds) ? ticket.holds : [];
      const openHold =
        ticket.repairStatus === RepairStatus.ON_HOLD
          ? (holds.find((h) => h.endedAt === null) ?? null)
          : null;

      // Spec 0049, AC-21: a held ticket is late only as Parts late (AC-14)
      if (canViewAll && openHold) {
        if (holdIsLate(openHold, now)) {
          candidates.push({
            vehicleId: ticket.vehicleId,
            ticketId: ticket.id,
            referralId: null,
            plate,
            garageName,
            kind: 'partsLate',
            text: partsLateNeedYouText(
              openHold.reason.code,
              openHold.expectedAt,
            ),
            since: openHold.expectedAt.toISOString(),
            sinceDate: openHold.expectedAt,
          });
        }
        if (holdTooLong(openHold, holdMaxDays, now)) {
          candidates.push({
            vehicleId: ticket.vehicleId,
            ticketId: ticket.id,
            referralId: null,
            plate,
            garageName,
            kind: 'holdTooLong',
            text: holdTooLongNeedYouText(
              openHold.reasonName,
              openHold.startedAt,
              now,
            ),
            since: openHold.startedAt.toISOString(),
            sinceDate: openHold.startedAt,
          });
        }
      }

      // Spec 0049, AC-21: any undecided hold, open or ended, someone else placed
      const toConfirm = canDecideHolds
        ? holds.find(
            (h) =>
              h.decision === HoldDecision.PENDING &&
              ability.can('approveHold', ticketSubject) &&
              ability.can(
                'decide',
                subject('TicketHold', h as unknown as TicketHold),
              ),
          )
        : undefined;
      if (toConfirm) {
        candidates.push({
          vehicleId: ticket.vehicleId,
          ticketId: ticket.id,
          referralId: null,
          plate,
          garageName,
          kind: 'holdToConfirm',
          text: holdToConfirmNeedYouText(toConfirm.reasonName),
          since: toConfirm.startedAt.toISOString(),
          sinceDate: toConfirm.startedAt,
          amber: holdConfirmOverdue(toConfirm, holdConfirmHours, now),
        });
      }

      if (canViewAll && ticket.repairStatus !== RepairStatus.ON_HOLD) {
        const shopLate = lateShopJob(ticket, now);
        if (shopLate) {
          candidates.push({
            vehicleId: ticket.vehicleId,
            ticketId: ticket.id,
            referralId: null,
            plate,
            garageName,
            kind: 'late',
            text: 'Late, no word from the shop',
            since: shopLate.expectedAt.toISOString(),
            sinceDate: shopLate.expectedAt,
          });
        }
      }

      if (
        canRespond &&
        Array.isArray(ticket.expediteRequests) &&
        ticket.expediteRequests.length > 0 &&
        atGarage(ability, 'respond', ticket.garageId)
      ) {
        const req = ticket.expediteRequests[0];
        candidates.push({
          vehicleId: ticket.vehicleId,
          ticketId: ticket.id,
          referralId: null,
          plate,
          garageName,
          kind: 'bms',
          text: bmsNeedYouText(req.neededBy),
          since: req.receivedAt.toISOString(),
          sinceDate: req.receivedAt,
        });
      }

      if (
        canApprove &&
        atGarage(ability, 'outsourceApprove', ticket.garageId)
      ) {
        const awaitingJob = ticket.outsourcedJobs.find(
          (j) => j.state === OutsourcedJobState.AWAITING_APPROVAL,
        );
        if (awaitingJob) {
          const auditTime = this.findAwaitingApprovalAt(
            quoteAuditsByTicket.get(ticket.id) ?? [],
            awaitingJob.id,
          );
          const sinceDate =
            auditTime ??
            awaitingJob.returnedAt ??
            awaitingJob.closeSubmittedAt ??
            ticket.statusChangedAt;
          const finalCost =
            awaitingJob.finalCost != null
              ? Number(awaitingJob.finalCost)
              : null;
          candidates.push({
            vehicleId: ticket.vehicleId,
            ticketId: ticket.id,
            referralId: null,
            plate,
            garageName,
            kind: 'shopQuote',
            text: shopQuoteNeedYouText(finalCost),
            since: sinceDate.toISOString(),
            sinceDate,
          });
        } else if (ticket.repairStatus === RepairStatus.PENDING_APPROVAL) {
          candidates.push({
            vehicleId: ticket.vehicleId,
            ticketId: ticket.id,
            referralId: null,
            plate,
            garageName,
            kind: 'approval',
            text: 'Waiting for your approval',
            since: ticket.statusChangedAt.toISOString(),
            sinceDate: ticket.statusChangedAt,
          });
        }
      }

      if (
        canVerify &&
        ticket.repairStatus === RepairStatus.FOR_VERIFICATION &&
        ability.can('verify', ticketSubject)
      ) {
        const parts = Array.isArray(ticket.repairParts)
          ? ticket.repairParts
          : [];
        if (requireCosts && !hasCosts({ ...ticket, repairParts: parts })) {
          candidates.push({
            vehicleId: ticket.vehicleId,
            ticketId: ticket.id,
            referralId: null,
            plate,
            garageName,
            kind: 'costs',
            text: 'Costs to add',
            since: ticket.statusChangedAt.toISOString(),
            sinceDate: ticket.statusChangedAt,
          });
        }

        const waitedMs = now.getTime() - ticket.statusChangedAt.getTime();
        if (!holdsGaragesAll || waitedMs >= signoffWaitMs) {
          const leadMechanicName = ticket.assignments[0]?.mechanic.name ?? null;
          candidates.push({
            vehicleId: ticket.vehicleId,
            ticketId: ticket.id,
            referralId: null,
            plate,
            garageName,
            kind: 'signoff',
            text: signoffNeedYouText(leadMechanicName, holdsGaragesAll),
            since: ticket.statusChangedAt.toISOString(),
            sinceDate: ticket.statusChangedAt,
          });
        }
      }

      if (
        canAssign &&
        Array.isArray(ticket.transferRequests) &&
        ticket.transferRequests.length > 0 &&
        atGarage(ability, 'assign', ticket.garageId)
      ) {
        const tr = ticket.transferRequests[0];
        if (
          ability.can(
            'decide',
            subject('TransferRequest', tr as unknown as TransferRequest),
          )
        ) {
          candidates.push({
            vehicleId: ticket.vehicleId,
            ticketId: ticket.id,
            referralId: null,
            plate,
            garageName,
            kind: 'handoff',
            text: handoffNeedYouText(
              tr.mechanic?.name ?? tr.requestedByName ?? null,
            ),
            since: tr.createdAt.toISOString(),
            sinceDate: tr.createdAt,
          });
        }
      }

      // Open with no mechanic, or work started and its last mechanic left (a deleted or
      // deactivated account keeps In progress and On hold as they were)
      if (
        canAssign &&
        RELEASABLE_STATUSES.includes(ticket.repairStatus) &&
        ticket.assignments.length === 0 &&
        atGarage(ability, 'assign', ticket.garageId)
      ) {
        const movedFrom = movedFromByTicket.get(ticket.id) ?? null;
        const started = ticket.repairStatus !== RepairStatus.OPEN;
        const sinceDate = started ? ticket.statusChangedAt : ticket.createdAt;
        candidates.push({
          vehicleId: ticket.vehicleId,
          ticketId: ticket.id,
          referralId: null,
          plate,
          garageName,
          kind: 'noMechanic',
          text: started
            ? noMechanicStartedNeedYouText()
            : noMechanicNeedYouText(ticket.createdAt, now, movedFrom),
          since: sinceDate.toISOString(),
          sinceDate,
        });
      }
    }

    for (const referral of referrals) {
      if (!inCallerGarages(ability, referral.vehicle.garageId)) continue;
      const linkedOpenTicketId =
        openTicketByVehicle.get(referral.vehicleId) ??
        (Array.isArray(referral.vehicle.repairTickets)
          ? (referral.vehicle.repairTickets[0]?.id ?? null)
          : null);
      candidates.push({
        vehicleId: referral.vehicleId,
        ticketId: linkedOpenTicketId,
        referralId: referral.id,
        plate: referral.vehicle.plateNumber || referral.vehiclePlate,
        garageName: referral.vehicle.garage?.name ?? '',
        kind: 'vmms',
        text: vmmsNeedYouText(referral.source, referral.findings),
        since: referral.receivedAt.toISOString(),
        sinceDate: referral.receivedAt,
      });
    }

    const rows = pickAndSortNeedYou(candidates);
    return {
      total: rows.length,
      rows,
    };
  }

  private findAwaitingApprovalAt(
    rows: {
      action: string;
      changes: Prisma.JsonValue;
      createdAt: Date;
    }[],
    jobId: string,
  ): Date | null {
    for (const row of rows) {
      const changes = readChanges(row.changes);
      if (row.action === 'OUTSOURCE_CLOSE_SUBMITTED') {
        const jobField = changes.find((c) => c.field === 'outsourcedJobId');
        if (!jobField || jobField.after === jobId) return row.createdAt;
      }
      if (
        changes.some(
          (c) =>
            c.after === 'AWAITING_APPROVAL' ||
            (c.field === 'repairStatus' && c.after === 'PENDING_APPROVAL'),
        )
      ) {
        return row.createdAt;
      }
    }
    return null;
  }

  async buildTeam(sub: string, pickedGarageId: string): Promise<TeamSection> {
    const mechanics = await this.prisma.mechanic.findMany({
      where: {
        isActive: true,
        assignable: true,
        OR: [
          { garageId: pickedGarageId },
          {
            assignments: {
              some: {
                repairTicket: {
                  garageId: pickedGarageId,
                  repairStatus: { in: RELEASABLE_STATUSES },
                },
              },
            },
          },
        ],
      },
      select: {
        id: true,
        authUserId: true,
        name: true,
        garageId: true,
        garage: { select: { id: true, name: true } },
        assignments: {
          where: {
            repairTicket: {
              repairStatus: { in: [...FREE_BLOCKING_STATUSES] },
            },
          },
          select: {
            repairTicket: {
              select: {
                id: true,
                garageId: true,
                repairStatus: true,
              },
            },
          },
        },
        timeEntries: {
          where: { endedAt: null, removedAt: null },
          orderBy: { startedAt: 'desc' },
          take: 1,
          select: {
            repairTicketId: true,
            repairTicket: {
              select: {
                garageId: true,
                vehicle: { select: { plateNumber: true } },
              },
            },
          },
        },
      },
    });

    const people: TeamPerson[] = mechanics.map((m) => {
      const running = m.timeEntries[0] ?? null;
      const runningHere =
        running && running.repairTicket.garageId === pickedGarageId
          ? running
          : null;
      const activeIds = new Set(m.assignments.map((a) => a.repairTicket.id));
      if (runningHere) activeIds.add(runningHere.repairTicketId);
      const activeCount = activeIds.size;

      const fromGarage =
        m.garageId === pickedGarageId ? null : (m.garage?.name ?? null);
      const you = m.authUserId === sub;

      if (runningHere) {
        return {
          userId: m.authUserId,
          mechanicId: m.id,
          name: m.name,
          initials: personInitials(m.name),
          fromGarage,
          you,
          state: 'on',
          onPlate: runningHere.repairTicket.vehicle.plateNumber,
          more: Math.max(0, activeCount - 1),
          trucks: Math.max(1, activeCount),
        };
      }

      if (activeCount > 0) {
        return {
          userId: m.authUserId,
          mechanicId: m.id,
          name: m.name,
          initials: personInitials(m.name),
          fromGarage,
          you,
          state: 'trucks',
          onPlate: null,
          more: 0,
          trucks: activeCount,
        };
      }

      return {
        userId: m.authUserId,
        mechanicId: m.id,
        name: m.name,
        initials: personInitials(m.name),
        fromGarage,
        you,
        state: 'free',
        onPlate: null,
        more: 0,
        trucks: 0,
      };
    });

    people.sort(
      (a, b) =>
        TEAM_STATE_RANK[a.state] - TEAM_STATE_RANK[b.state] ||
        a.name.localeCompare(b.name),
    );

    return { people };
  }

  async buildMyWork(
    mechanicId: string,
    ability: AppAbility,
    now: Date,
  ): Promise<MyWorkSection> {
    const weekBounds = manilaWeekBounds(now);
    const monthBounds = manilaMonthBounds(now);

    const [
      openTickets,
      runningEntries,
      weekEntries,
      signedOffRows,
      monthCount,
    ] = await Promise.all([
      this.prisma.repairTicket.findMany({
        where: {
          repairStatus: { in: OPEN_STATUSES },
          assignments: { some: { mechanicId } },
        },
        select: {
          id: true,
          repairNumber: true,
          repairStatus: true,
          dueAt: true,
          statusChangedAt: true,
          sentBackAt: true,
          updatedAt: true,
          holds: openHoldLateSelect,
          vehicle: {
            select: {
              id: true,
              plateNumber: true,
              make: true,
              model: true,
            },
          },
          issues: {
            orderBy: { createdAt: 'asc' },
            select: {
              description: true,
              steps: { select: { checkedAt: true } },
            },
          },
          outsourcedJobs: {
            where: { state: OutsourcedJobState.AT_SHOP },
            select: { state: true, expectedAt: true },
          },
        },
      }),
      this.prisma.timeEntry.findMany({
        where: { mechanicId, endedAt: null, removedAt: null },
        orderBy: { startedAt: 'desc' },
        take: 1,
        select: { id: true, repairTicketId: true, startedAt: true },
      }),
      this.prisma.timeEntry.findMany({
        where: {
          mechanicId,
          removedAt: null,
          startedAt: { lt: weekBounds.sundayStart },
          OR: [{ endedAt: null }, { endedAt: { gt: weekBounds.mondayStart } }],
        },
        select: { startedAt: true, endedAt: true },
      }),
      this.prisma.repairTicket.findMany({
        where: {
          repairStatus: RepairStatus.CLOSED,
          assignments: { some: { mechanicId } },
          OR: [
            {
              verifiedAt: {
                gte: weekBounds.mondayStart,
                lt: weekBounds.nextMondayStart,
              },
            },
            {
              verifiedAt: null,
              closedAt: {
                gte: weekBounds.mondayStart,
                lt: weekBounds.nextMondayStart,
              },
            },
          ],
        },
        orderBy: [
          { verifiedAt: { sort: 'desc', nulls: 'last' } },
          { closedAt: { sort: 'desc', nulls: 'last' } },
          { id: 'desc' },
        ],
        select: {
          id: true,
          repairNumber: true,
          verifiedAt: true,
          closedAt: true,
          vehicle: { select: { plateNumber: true, model: true } },
          issues: {
            orderBy: { createdAt: 'asc' },
            take: 1,
            select: { description: true },
          },
        },
      }),
      this.prisma.repairTicket.count({
        where: {
          repairStatus: RepairStatus.CLOSED,
          assignments: { some: { mechanicId } },
          OR: [
            { verifiedAt: { gte: monthBounds.from, lt: monthBounds.to } },
            {
              verifiedAt: null,
              closedAt: { gte: monthBounds.from, lt: monthBounds.to },
            },
          ],
        },
      }),
    ]);

    const sentBackTicketIds = openTickets
      .filter(
        (t) =>
          t.sentBackAt !== null &&
          (t.repairStatus === RepairStatus.IN_PROGRESS ||
            t.repairStatus === RepairStatus.ON_HOLD),
      )
      .map((t) => t.id);

    const sentBackReasons = await this.loadSentBackReasons(sentBackTicketIds);

    const runningEntry = runningEntries[0] ?? null;

    const describeTicket = (t: (typeof openTickets)[number]) => {
      const stepsTotal = t.issues.reduce((sum, i) => sum + i.steps.length, 0);
      const stepsDone = t.issues.reduce(
        (sum, i) => sum + i.steps.filter((s) => s.checkedAt !== null).length,
        0,
      );
      const firstIssue = t.issues[0]?.description
        ? issueText(t.issues[0].description)
        : '';
      return {
        stepsTotal,
        stepsDone,
        issue: firstIssue,
        late: isLate(t, now),
        sentBackReason: sentBackReasons.get(t.id) ?? null,
      };
    };

    const groupOf = (
      t: (typeof openTickets)[number],
    ): MyWorkOpenGroup | null => {
      if (t.repairStatus === RepairStatus.IN_PROGRESS) {
        return t.sentBackAt !== null ? 'sentBack' : 'inProgress';
      }
      if (t.repairStatus === RepairStatus.ON_HOLD) return 'onHold';
      if (t.repairStatus === RepairStatus.ASSIGNED) return 'notStarted';
      return null;
    };

    const activeOpen = openTickets
      .flatMap((t) => {
        const group = groupOf(t);
        return group ? [{ ticket: t, group, meta: describeTicket(t) }] : [];
      })
      .sort((a, b) => {
        const rankDiff = OPEN_GROUP_RANK[a.group] - OPEN_GROUP_RANK[b.group];
        if (rankDiff !== 0) return rankDiff;
        const aDue = a.ticket.dueAt?.getTime() ?? Number.POSITIVE_INFINITY;
        const bDue = b.ticket.dueAt?.getTime() ?? Number.POSITIVE_INFINITY;
        if (aDue !== bDue) return aDue - bDue;
        return (
          a.ticket.statusChangedAt.getTime() -
            b.ticket.statusChangedAt.getTime() ||
          a.ticket.id.localeCompare(b.ticket.id)
        );
      });

    let onNow: MyWorkOnNow | null = null;
    if (runningEntry) {
      const runningTicket = openTickets.find(
        (t) => t.id === runningEntry.repairTicketId,
      );
      if (runningTicket) {
        const meta = describeTicket(runningTicket);
        onNow = {
          ticketId: runningTicket.id,
          repairNumber: runningTicket.repairNumber,
          plate: runningTicket.vehicle.plateNumber,
          model: runningTicket.vehicle.model,
          issue: meta.issue,
          status: runningTicket.repairStatus,
          dueAt: runningTicket.dueAt?.toISOString() ?? null,
          late: meta.late,
          stepsDone: meta.stepsDone,
          stepsTotal: meta.stepsTotal,
          running: true,
          entryId: runningEntry.id,
          startedAt: runningEntry.startedAt.toISOString(),
          sentBackReason: meta.sentBackReason,
          lastUpdatedAt: runningTicket.updatedAt.toISOString(),
        };
      }
    }

    if (!onNow) {
      const nextToStart = activeOpen.find(
        (item) =>
          item.group === 'sentBack' ||
          item.group === 'inProgress' ||
          item.group === 'notStarted',
      );
      if (nextToStart) {
        const { ticket: t, meta } = nextToStart;
        onNow = {
          ticketId: t.id,
          repairNumber: t.repairNumber,
          plate: t.vehicle.plateNumber,
          model: t.vehicle.model,
          issue: meta.issue,
          status: t.repairStatus,
          dueAt: t.dueAt?.toISOString() ?? null,
          late: meta.late,
          stepsDone: meta.stepsDone,
          stepsTotal: meta.stepsTotal,
          running: false,
          entryId: null,
          startedAt: null,
          sentBackReason: meta.sentBackReason,
          lastUpdatedAt: t.updatedAt.toISOString(),
        };
      }
    }

    const open: MyWorkOpenTruck[] = activeOpen
      .filter((item) => item.ticket.id !== onNow?.ticketId)
      .map(({ ticket: t, group, meta }) => ({
        ticketId: t.id,
        repairNumber: t.repairNumber,
        plate: t.vehicle.plateNumber,
        model: t.vehicle.model,
        issue: meta.issue,
        status: t.repairStatus,
        group,
        sentBackReason: meta.sentBackReason,
        stepsDone: meta.stepsDone,
        stepsTotal: meta.stepsTotal,
        dueAt: t.dueAt?.toISOString() ?? null,
        late: meta.late,
      }));

    const withChief = openTickets
      .filter(
        (t) =>
          t.repairStatus === RepairStatus.FOR_VERIFICATION &&
          t.id !== onNow?.ticketId,
      )
      .sort(
        (a, b) =>
          a.statusChangedAt.getTime() - b.statusChangedAt.getTime() ||
          a.id.localeCompare(b.id),
      )
      .map((t) => ({
        ticketId: t.id,
        repairNumber: t.repairNumber,
        plate: t.vehicle.plateNumber,
        model: t.vehicle.model,
        issue: t.issues[0]?.description
          ? issueText(t.issues[0].description)
          : '',
        since: t.statusChangedAt.toISOString(),
      }));

    const signedOff = signedOffRows.slice(0, 5).map((t) => ({
      ticketId: t.id,
      repairNumber: t.repairNumber,
      plate: t.vehicle.plateNumber,
      model: t.vehicle.model,
      issue: t.issues[0]?.description ? issueText(t.issues[0].description) : '',
      verifiedAt: (t.verifiedAt ?? t.closedAt ?? now).toISOString(),
    }));
    const signedOffMore = Math.max(0, signedOffRows.length - 5);

    let totalWeekSeconds = 0;
    const days = weekBounds.monToSatDays.map((bucket) => {
      let daySeconds = 0;
      for (const entry of weekEntries) {
        const end = entry.endedAt ?? now;
        const from =
          entry.startedAt > bucket.from ? entry.startedAt : bucket.from;
        const to = end < bucket.to ? end : bucket.to;
        if (to > from) {
          daySeconds += secondsBetween(from, to);
        }
      }
      totalWeekSeconds += daySeconds;
      return {
        day: bucket.day,
        minutes: Math.floor(daySeconds / 60),
      };
    });

    const orderedOpenTrucks = [
      ...(onNow
        ? openTickets
            .filter((t) => t.id === onNow.ticketId)
            .map((t) => t.vehicle)
        : []),
      ...activeOpen
        .filter((item) => item.ticket.id !== onNow?.ticketId)
        .map((item) => item.ticket.vehicle),
      ...openTickets
        .filter((t) => t.repairStatus === RepairStatus.FOR_VERIFICATION)
        .map((t) => t.vehicle),
      ...openTickets
        .filter(
          (t) =>
            t.repairStatus !== RepairStatus.FOR_VERIFICATION &&
            groupOf(t) === null,
        )
        .map((t) => t.vehicle),
    ];

    const guides = await this.loadGuidesForTrucks(ability, orderedOpenTrucks);
    const rawAppUrl = this.settings.get('dashboard.phone_app_url').trim();

    return {
      onNow,
      otherTrucks: {
        open,
        withChief,
        signedOff,
        signedOffMore,
        monthCount,
      },
      week: {
        totalMinutes: Math.floor(totalWeekSeconds / 60),
        days,
      },
      guides,
      appUrl: rawAppUrl.length > 0 ? rawAppUrl : null,
    };
  }

  private async loadSentBackReasons(
    ticketIds: string[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (ticketIds.length === 0) return out;
    const rows = await this.prisma.auditLog.findMany({
      where: {
        repairTicketId: { in: ticketIds },
        action: { in: ['STATUS_CHANGE', 'STATUS_OVERRIDE'] },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        repairTicketId: true,
        action: true,
        changes: true,
        note: true,
        actorName: true,
        actorEmail: true,
        createdAt: true,
      },
    });
    const byTicket = new Map<string, typeof rows>();
    for (const row of rows) {
      if (!row.repairTicketId) continue;
      const list = byTicket.get(row.repairTicketId) ?? [];
      if (list.length < REJECTION_SCAN_ROWS) {
        list.push(row);
        byTicket.set(row.repairTicketId, list);
      }
    }
    for (const [ticketId, ticketRows] of byTicket.entries()) {
      const rejection = lastRejectionFrom(ticketRows);
      if (rejection?.remarks) {
        out.set(ticketId, rejection.remarks);
      }
    }
    return out;
  }

  private async loadGuidesForTrucks(
    ability: AppAbility,
    trucks: { plateNumber: string; make: string | null; model: string }[],
  ): Promise<MyWorkGuide[]> {
    if (!ability.can('knowledge.view', 'Permission') || trucks.length === 0) {
      return [];
    }
    const truckPairs = trucks.map((v) => ({
      plate: v.plateNumber,
      makeKey: modelKey(v.make),
      modelKey: modelKey(v.model),
    }));
    const uniquePairs = [
      ...new Map(
        truckPairs.map((p) => [
          `${p.makeKey}|${p.modelKey}`,
          { makeKey: p.makeKey, modelKey: p.modelKey },
        ]),
      ).values(),
    ];
    if (uniquePairs.length === 0) return [];

    const entries = await this.prisma.knowledgeEntry.findMany({
      where: {
        status: KnowledgeEntryStatus.ACTIVE,
        truckModels: { some: { OR: uniquePairs } },
      },
      select: {
        id: true,
        name: true,
        truckModels: { select: { makeKey: true, modelKey: true } },
      },
    });
    if (entries.length === 0) return [];

    const pickedCounts = await this.prisma.knowledgeOffer.groupBy({
      by: ['entryId'],
      where: {
        entryId: { in: entries.map((e) => e.id) },
        outcome: OfferOutcome.PICKED,
      },
      _count: { _all: true },
    });
    const countByEntry = new Map(
      pickedCounts.map((row) => [row.entryId, row._count._all]),
    );

    return entries
      .map((entry) => {
        const modelSet = new Set(
          entry.truckModels.map((m) => `${m.makeKey}|${m.modelKey}`),
        );
        const matchedTruck = truckPairs.find((t) =>
          modelSet.has(`${t.makeKey}|${t.modelKey}`),
        );
        return {
          id: entry.id,
          name: entry.name,
          plate: matchedTruck?.plate ?? truckPairs[0].plate,
          used: countByEntry.get(entry.id) ?? 0,
        };
      })
      .sort((a, b) => b.used - a.used || a.name.localeCompare(b.name))
      .slice(0, 5);
  }
}
