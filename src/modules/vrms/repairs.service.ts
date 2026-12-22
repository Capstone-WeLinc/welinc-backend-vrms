import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Optional,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { subject } from '@casl/ability';
import { permittedFieldsOf } from '@casl/ability/extra';
import {
  HoldDecision,
  KnowledgeEntryStatus,
  Prisma,
  RepairStatus,
  type RepairTicket,
} from '@prisma/client';
import { clearIssueReviews, NO_REVIEW } from './issue-reviews';
import { applyStatusMove } from './apply-status-move';
import {
  COST_SAVE_STATUSES,
  COSTS_STATUS_REFUSAL,
  costsEditable,
  detailHoldView,
  listHoldView,
  mayDecide,
  openHoldInclude,
  partsToAddWhere,
  sortOnHold,
} from './holds/hold-view';
import {
  canRequestTransfer,
  transferView,
  waitingTransferInclude,
} from './transfers/transfer-views';
import {
  applyManualDueAt,
  assertManualDueAt,
  dueSoonAt,
  recomputeDueAt,
  type RecomputeOptions,
} from './due-dates';
import {
  livePhotoCounts,
  PhotoCounts,
  photoNeedUnmet,
  PhotoSwitches,
} from './photo-rules';
import {
  findMove,
  invalidMoveMessage,
  overrideMove,
  statusMovesFrom,
  type TicketMove,
} from './ticket-transitions';
import { reopenGuard, sameStatus, statusChanged } from './status-override';
import { findOpenTicket, openTicketExists } from './open-ticket';
import { generateRepairNumber, isRepairNumberCollision } from './repair-number';
import { StatusOverrideDto } from './dto/status-override.dto';
import { RoleCode } from '../../auth/roles';
import {
  type AppAbility,
  canViewCosts,
  abilityUserId,
  COST_FIELDS,
  garagesOf,
} from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import {
  AuditCategory,
  AuditEvent,
  AuditEventData,
  auditData,
  driverAddedEvent,
  auditKindFilter,
  closedTicketTextEvent,
  costEvent,
  createdEvent,
  decodeCursor,
  encodeCursor,
  hiddenAuditEvents,
  knowledgeLinkEvent,
  lastRejectionFrom,
  lockedEvent,
  mechanicsChangedEvent,
  olderThan,
  readChanges,
  referralOpenedEvent,
  REJECTION_SCAN_ROWS,
  stampedAt,
  stepTickEvent,
  storedCosts,
  toAuditEvent,
  unlockEvent,
  whoName,
} from './audit-events';
import { resolvePartLinks } from './parts/part-link';
import { touchActivity } from './ticket-edits';
import { ticketTotal } from './ticket-total';
import {
  type ApprovalPolicy,
  approvalRuleFor,
  badOutsource,
  correctionNeedsApprover,
  correctionSelfApproval,
  OPEN_JOB_STATES,
  presentJob,
  SENDABLE_STATUSES,
  shopCostCorrectable,
  shopCostLocked,
} from './outsourcing/outsource-rules';
import {
  FINISHED_STATUSES,
  isFinished,
  OPEN_STATUSES,
} from './ticket-statuses';
import { lateTicketWhere, stageWhere } from './is-late';
import {
  assertTicketAction,
  assertTicketReadable,
  atGarage,
  inCallerGarages,
  pickedTicketWhere,
  readableTickets,
} from './ticket-access';
import type { RepeatRule } from '../integrations/repeat-repairs';
import { assertNoRetirementWaiting } from '../integrations/retirement-requests';
import { linkReferralPhotos } from '../attachments/referral-photo-link';
import { referralLabel } from '../integrations/referrals/referral-intake';
import {
  assignedTo,
  followsPicker,
  isInRoster,
  readView,
  viewWhere,
} from './repair-views';
import { repairSortOrder } from './repair-sort';
import {
  belowVmmsProblem,
  closingOdometerProblem,
  odometerProblem,
  vehicleOdometerFloor,
} from './odometer';
import {
  activeDriver,
  corporationName,
  driverForLicense,
  issueDescription,
} from './ticket-inputs';
import { queueVmmsRepairEvent } from '../integrations/vmms-repair-events';
import { waitingExpedites } from './expedite-views';
import {
  CHANGE_REASON,
  queueBmsRepairUpdate,
} from '../integrations/bms/bms-repair-updates';
import { applyFleetVehicle } from '../integrations/fleet/fleet-apply';
import {
  FleetUnavailableError,
  VmmsFleetClient,
  type FleetVehicle,
} from '../integrations/fleet/vmms-fleet.client';
import { DENIED } from '../../auth/permissions/permissions.guard';
import { CreateRepairDto } from './dto/create-repair.dto';
import { FindRepairsQueryDto } from './dto/find-repairs-query.dto';
import { HistoryQueryDto } from './dto/history-query.dto';
import { UpdateRepairStatusDto } from './dto/update-repair-status.dto';
import { UpdateCostsDto } from './dto/update-costs.dto';
import { UnlockTicketDto } from './dto/unlock-ticket.dto';
import {
  CheckIssueStepDto,
  LinkIssueKnowledgeDto,
} from './dto/link-issue-knowledge.dto';
import { loadStats } from '../knowledge/knowledge-stats';
import { matchRepeat, matchTicketRepeats } from '../knowledge/repeat-matcher';
import { loadTicketKnowledge } from '../knowledge/knowledge-ticket-view';
import { seesPartCosts } from '../knowledge/knowledge-actor';
import { saveNotFollowed } from '../knowledge/knowledge-feedback';
import { offersOnLink, recordOffers } from '../knowledge/knowledge-offers';
import { ModuleDisabledException } from '../../settings/module-disabled';
import { SettingsService } from '../../settings/settings.service';
import { MeaningSearchService } from '../ai/search/meaning-search.service';
import { EmbeddingService } from '../ai/embedding.service';
import { acceptSuggestion } from '../ai/suggestions/suggestion-accept';
import {
  NotificationsService,
  personActor,
} from '../notifications/notifications.service';
import {
  checkResolutions,
  formatIssue,
  issueInclude,
  LINKABLE_STATUSES,
  resolutionData,
  STALE_TICKET,
} from './ticket-knowledge';
import { computeVerifyChecks } from './verify-checks';
import { buildTimeLog, entryInclude } from './time-log/time-log-view';
import { suggestedHours } from './time-log/split-hours';
import { CLOCK_SKEW_MS } from './time-log/time-rules';
import { loadKnowledgeHints } from '../knowledge/knowledge-hints';

// ── Types ─────────────────────────────────────────────────────────────────────

type JwtUser = {
  sub: string;
  email: string;
  name: string;
  roles: { role: RoleCode; system: string }[];
  system: string;
};

const AUDIT_PAGE_SIZE = 50;

const LIST_PAGE_SIZE = 20;

// ── Helper ────────────────────────────────────────────────────────────────────

/** Validated `from` (inclusive) and `to` (exclusive) instants; `from >= to` is a 400. */
function parseRange(from: string | undefined, to: string | undefined) {
  const range = {
    from: from ? new Date(from) : undefined,
    to: to ? new Date(to) : undefined,
  };
  if (range.from && range.to && range.from >= range.to) {
    throw new BadRequestException('"from" must be before "to"');
  }
  return range;
}

/**
 * One option per verifier, sorted by name. The name is a snapshot per ticket, so a
 * renamed user can appear under two names; the most recent verification's name wins.
 */
/** Spec 0042, AC-18: whether the typed text is in the ticket's number, plate or driver. */
function wordHit(
  t: {
    repairNumber: string;
    vehicle: { plateNumber: string };
    driver: { name: string } | null;
  },
  search: string,
) {
  const q = search.toLowerCase();
  return [t.repairNumber, t.vehicle.plateNumber, t.driver?.name ?? ''].some(
    (v) => v.toLowerCase().includes(q),
  );
}

function verifierOptions(
  groups: {
    verifiedByUserId: string | null;
    verifiedByName: string | null;
    _max: { verifiedAt: Date | null };
  }[],
): { id: string; name: string }[] {
  const latest = new Map<string, { name: string; at: number }>();
  for (const g of groups) {
    if (!g.verifiedByUserId || !g.verifiedByName) continue;
    const at = g._max.verifiedAt?.getTime() ?? 0;
    const seen = latest.get(g.verifiedByUserId);
    if (!seen || at > seen.at) {
      latest.set(g.verifiedByUserId, { name: g.verifiedByName, at });
    }
  }
  return [...latest]
    .map(([id, { name }]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

type CostField = (typeof COST_FIELDS)[number];

/** The cost fields the caller may read; without ticket.costs.view, none (spec 0011, AC-11). */
function visibleCostFields(ability: AppAbility): ReadonlySet<CostField> {
  const permitted = permittedFieldsOf(ability, 'read', 'RepairTicket', {
    fieldsFrom: (rule) => rule.fields ?? [...COST_FIELDS],
  });
  return new Set(COST_FIELDS.filter((field) => permitted.includes(field)));
}

/**
 * Whether the caller may change this ticket's steps and known fixes (spec 0011, AC-12):
 * ticket.administer on any ticket, ticket.work on their own. Anyone else gets a 403. Status
 * moves check their own right per move (spec 0014, AC-6).
 */
function workAccess(
  ability: AppAbility,
  ticket: OwnedTicket,
): 'administer' | 'work' {
  const target = subject('RepairTicket', ticket);
  if (ability.can('administer', target)) return 'administer';
  if (ability.can('work', target)) return 'work';
  throw new ForbiddenException('You are not assigned to this repair ticket');
}

/** A ticket loaded with its assignments' welinc-auth ids, as both load shapes carry them. */
type MoveSubject = RepairTicket & {
  assignments: { mechanic: { authUserId: string | null } }[];
};

/** Whether the caller holds a status move's right on this ticket (spec 0014, AC-6). */
function mayMake(
  move: TicketMove,
  ability: AppAbility,
  ticket: MoveSubject,
): boolean {
  const target = subject('RepairTicket', ticket);
  switch (move.right) {
    case 'work':
      return ability.can('work', target) || ability.can('administer', target);
    case 'administer':
      return ability.can('administer', target);
    case 'verify':
      // ticket.verify on a ticket the caller may read and is not assigned to (the ability's
      // cannot rule); ticket.administer alone no longer closes
      return ability.can('verify', target) && ability.can('read', target);
    default:
      return false;
  }
}

/**
 * Spec 0015, AC-5: a ticket has costs when any cost column is set or a part is listed. Reads the
 * stored values, not what the caller may see.
 */
export function hasCosts(
  ticket: Pick<RepairTicket, 'partsCost' | 'laborCost' | 'totalCost'> & {
    repairParts?: unknown[];
  },
): boolean {
  return (
    ticket.partsCost != null ||
    ticket.laborCost != null ||
    ticket.totalCost != null ||
    (ticket.repairParts?.length ?? 0) > 0
  );
}

/** The status endpoint moves this caller may make on this ticket right now (AC-13). */
function movesFor(ticket: MoveSubject, ability: AppAbility): TicketMove[] {
  return statusMovesFrom(ticket.repairStatus).filter((m) =>
    mayMake(m, ability, ticket),
  );
}

/** The 400 for a move outside the table or owned by a later feature (AC-3). */
function invalidTransition(
  ticket: MoveSubject,
  to: RepairStatus,
  ability: AppAbility,
) {
  const from = ticket.repairStatus;
  const message =
    from === to && isFinished(from)
      ? 'Closed and Cancelled tickets are locked. An Admin must unlock this ticket first.'
      : invalidMoveMessage(from, to);
  return new BadRequestException({
    statusCode: 400,
    code: 'INVALID_TRANSITION',
    message,
    allowed: movesFor(ticket, ability).map((m) => m.to),
  });
}

/** Assignments loaded with the mechanic's welinc-auth id, so ownership conditions can match. */
const ownerInclude = {
  include: { mechanic: { select: { authUserId: true } } },
} satisfies Prisma.RepairTicket$assignmentsArgs;

type OwnedTicket = Prisma.RepairTicketGetPayload<{
  include: { assignments: typeof ownerInclude };
}>;

/**
 * Spec 0039, AC-20: the phone's tap time, never in the future past the skew and never before work
 * started on the ticket.
 */
function tickedAt(
  at: string | undefined,
  workStartedAt: Date | null,
  now: Date,
): Date {
  if (!at) return now;
  const tapped = new Date(at);
  if (tapped.getTime() > now.getTime() + CLOCK_SKEW_MS) return now;
  return workStartedAt && tapped < workStartedAt ? workStartedAt : tapped;
}

// ── Service ───────────────────────────────────────────────────────────────────

/** The relations a ticket is loaded with, for formatTicket. */
/** Where the cost save works on an open ticket (spec 0038, AC-6b adds the outside shop statuses). */

export const ticketInclude = {
  // isActive: spec 0029, AC-35's "Truck removed in VMMS"; vmmsVehicleId: spec 0033, AC-10
  vehicle: {
    select: {
      plateNumber: true,
      model: true,
      status: true,
      isActive: true,
      // Spec 0033, AC-12: truckInFleet
      deletedAt: true,
      vmmsVehicleId: true,
    },
  },
  driver: { select: { name: true, licenseNumber: true, isVerified: true } },
  garage: { select: { id: true, name: true } },
  // Spec 0029, AC-12: the referral a ticket was opened from, for the "From VMMS WO-…" chip
  referrals: {
    where: { status: 'OPENED_TICKET' },
    select: { workOrderNumber: true, source: true },
    take: 1,
  },
  // Spec 0029 (child 0005), AC-28: the retirement request and the tickets a decline links
  retirementRequest: {
    select: {
      status: true,
      reason: true,
      estimatedRepairCost: true,
      decisionReason: true,
      decidedAt: true,
    },
  },
  previousTicket: { select: { id: true, repairNumber: true } },
  followUpTickets: {
    orderBy: { createdAt: 'asc' },
    take: 1,
    select: { id: true, repairNumber: true },
  },
  issues: issueInclude,
  assignments: {
    orderBy: { assignedAt: 'asc' },
    select: {
      mechanicId: true,
      // authUserId so the ability's ownership condition can match a loaded ticket
      mechanic: {
        select: {
          id: true,
          name: true,
          authUserId: true,
          isActive: true,
          // Spec 0046, AC-15: "from Pulilan" on a borrowed mechanic
          garage: { select: { id: true, name: true } },
        },
      },
    },
  },
  repairParts: { orderBy: { createdAt: 'asc' } },
  // Spec 0034: the one waiting transfer request, for the banner and the list marker
  transferRequests: waitingTransferInclude,
  // Spec 0049: the open hold, for the hold banner, list rows and lateness (AC-14, AC-20)
  holds: openHoldInclude,
  // The open shop job (at most one, index outsourced_jobs_one_open): its quote for list rows, and
  // spec 0038, 0004 AC-47: who closed the job awaiting approval, so approvers skip their own
  outsourcedJobs: {
    where: { state: { in: ['AT_SHOP', 'AWAITING_APPROVAL'] } },
    take: 1,
    select: { state: true, closedByUserId: true, authorizedAmount: true },
  },
} satisfies Prisma.RepairTicketInclude;

export type TicketRow = Prisma.RepairTicketGetPayload<{
  include: typeof ticketInclude;
}>;

@Injectable()
export class RepairsService {
  private readonly logger = new Logger(RepairsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly embeddings: EmbeddingService,
    private readonly fleet: VmmsFleetClient,
    private readonly notifications: NotificationsService,
    @Optional() private readonly meaning?: MeaningSearchService,
  ) {}

  /**
   * Spec 0030, AC-5: the other services' way into the due date recompute, with this service's
   * settings. Runs inside their transaction, after their own writes.
   */
  recomputeDueAt(
    tx: Prisma.TransactionClient,
    ticketId: string,
    options: RecomputeOptions,
  ) {
    return recomputeDueAt(tx, ticketId, this.settings, options);
  }

  private async dueFields(tx: Prisma.TransactionClient, ticketId: string) {
    return tx.repairTicket.findUniqueOrThrow({
      where: { id: ticketId },
      select: { dueAt: true, dueAtSource: true, lastActivityAt: true },
    });
  }

  // ── Create repair ticket ─────────────────────────────────────────────────

  async create(dto: CreateRepairDto, user: JwtUser, ability: AppAbility) {
    // Checks that need no lock run first, outside the transaction (spec 0016, AC-2). Only trucks
    // linked to VMMS can be picked (spec 0029, AC-5)
    const vehicle = await this.prisma.vehicle.findFirst({
      where: {
        plateNumber: dto.vehiclePlate,
        isActive: true,
        deletedAt: null,
        vmmsVehicleId: { not: null },
      },
    });
    if (!vehicle?.vmmsVehicleId) {
      throw new BadRequestException(
        `Vehicle with plate number "${dto.vehiclePlate}" not found`,
      );
    }
    const { fresh, fleetStale } = await this.freshTruck(vehicle.vmmsVehicleId);

    const garage = await this.prisma.garage.findFirst({
      where: {
        name: dto.garageLocation,
        isActive: true,
        deletedAt: null,
      },
    });
    if (!garage) {
      throw new BadRequestException(
        `Garage location "${dto.garageLocation}" not found`,
      );
    }
    // Spec 0046, AC-19: a limited person opens tickets only in their own garages
    if (!atGarage(ability, 'create', garage.id)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'OTHER_GARAGE',
        garage: garage.name,
        message: `You can open tickets only at your garages, not at ${garage.name}.`,
      });
    }

    // Spec 0048, AC-23: custom due date needs ticket.due_date.edit and must be after now
    let customDueAt: Date | null = null;
    if (dto.dueAt != null) {
      if (!atGarage(ability, 'editDueDate', garage.id)) {
        throw new ForbiddenException(DENIED);
      }
      customDueAt = new Date(dto.dueAt);
      assertManualDueAt(customDueAt, new Date());
    }

    // Spec 0007, AC-26: each issue's category must be active, and a picked entry Active
    const { categories, entries } = await this.issueSources(dto);

    // Spec 0016, AC-4: the account and the corporation snapshot
    const corporation = await this.corporationFor(dto);

    // Spec 0029, AC-8 and AC-11: a ticket from a VMMS referral, for its truck only
    const referral = dto.referralId
      ? await this.referralFor(dto.referralId, vehicle.id, garage.id, ability)
      : null;

    // Spec 0016, AC-6: exactly one of an existing driver or a new one; spec 0029, AC-8: a
    // referral ticket may have none
    if (dto.driverId && dto.newDriver) {
      throw new BadRequestException('Choose or add a driver.');
    }
    if (!referral && !dto.driverId && !dto.newDriver) {
      throw new BadRequestException('Choose or add a driver.');
    }
    if (dto.driverId) await activeDriver(this.prisma, dto.driverId);

    // Mechanics are optional (spec 0016, AC-1). Spec 0048, AC-24: assigning on create needs
    // ticket.assign and every mechanic must be active and assignable. A mechanic from another
    // garage is allowed, as when editing mechanics (spec 0046, AC-15).
    const mechanicIds = [...new Set((dto.mechanics ?? []).map((m) => m.id))];
    // Names for the MECHANIC_ASSIGNED row, in the order they were picked (spec 0021, AC-5b)
    let mechanicNames: string[] = [];
    if (mechanicIds.length > 0) {
      if (!atGarage(ability, 'assign', garage.id)) {
        throw new ForbiddenException(DENIED);
      }
      const active = await this.prisma.mechanic.findMany({
        where: {
          id: { in: mechanicIds },
          isActive: true,
          assignable: true,
        },
        select: { id: true, name: true },
      });
      if (active.length !== mechanicIds.length) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'MECHANIC_NOT_ASSIGNABLE',
          message: 'One or more chosen mechanics cannot be assigned.',
        });
      }
      const nameOf = new Map(active.map((m) => [m.id, m.name]));
      mechanicNames = mechanicIds.map((mid) => nameOf.get(mid)!);
    }

    // A repairNumber collision regenerates the number and retries once, then answers 500
    let ticket: TicketRow | undefined;
    for (let attempt = 0; attempt < 2 && !ticket; attempt++) {
      const repairNumber = dto.repairNumber ?? generateRepairNumber();
      try {
        ticket = await this.prisma.$transaction((tx) =>
          this.createLocked(tx, {
            dto,
            user,
            repairNumber,
            vehicleId: vehicle.id,
            garageId: garage.id,
            mechanicIds,
            mechanicNames,
            corporation,
            categories,
            entries,
            referral,
            fresh,
            customDueAt,
          }),
        );
      } catch (error) {
        if (!isRepairNumberCollision(error)) throw error;
        if (attempt === 1 || dto.repairNumber) {
          this.logger.error(`Repair number collision on ${repairNumber}`);
          throw new InternalServerErrorException(
            'Could not create the repair ticket. Try again.',
          );
        }
      }
    }
    if (!ticket) throw new InternalServerErrorException();

    this.logger.log(
      `Repair ticket created — ${ticket.repairNumber} by ${user.email}`,
    );
    // Never awaited: embedding must not fail or slow the save (spec 0013, AC-14)
    void this.embeddings.embedIssuesInBackground(
      ticket.issues.map((i) => i.id),
    );
    // Spec 0029, AC-5: the form says "VMMS can't be reached, using the last copy"
    return { ...(await this.present(ticket, ability)), fleetStale };
  }

  /**
   * Spec 0029 (child 0001), AC-5: the truck read fresh from VMMS before the ticket is saved. A
   * truck VMMS doesn't have refuses the ticket; when VMMS can't be reached, create uses the copy.
   */
  private async freshTruck(
    vmmsVehicleId: string,
  ): Promise<{ fresh: FleetVehicle | null; fleetStale: boolean }> {
    let fresh: FleetVehicle | null;
    try {
      fresh = await this.fleet.vehicle(vmmsVehicleId);
    } catch (error) {
      if (!(error instanceof FleetUnavailableError)) throw error;
      this.logger.warn(
        `Ticket create uses the truck copy, VMMS unavailable: ${error.reason}`,
      );
      return { fresh: null, fleetStale: true };
    }
    if (!fresh) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'VEHICLE_NOT_IN_VMMS',
        message:
          'VMMMS no longer has this truck. Ask VMMMS Operations to add it.',
      });
    }
    return { fresh, fleetStale: false };
  }

  /**
   * The locked part of create (spec 0016, AC-2): lock the truck's row, refuse a second open
   * ticket, then write everything or nothing.
   */
  private async createLocked(
    tx: Prisma.TransactionClient,
    input: {
      dto: CreateRepairDto;
      user: JwtUser;
      repairNumber: string;
      vehicleId: string;
      garageId: string;
      mechanicIds: string[];
      mechanicNames: string[];
      corporation: string | null;
      categories: Map<string, { id: string; name: string }>;
      entries: Map<
        string,
        {
          id: string;
          name: string;
          version: number | null;
          steps: { position: number; text: string }[];
        }
      >;
      referral: { id: string; workOrderNumber: string } | null;
      /** The truck as VMMS has it now; null when VMMS can't be reached (AC-5). */
      fresh: FleetVehicle | null;
      /** Spec 0048, AC-23: hand set due date on create, or null for automatic (spec 0030). */
      customDueAt: Date | null;
    },
  ) {
    const {
      dto,
      user,
      repairNumber,
      mechanicIds,
      corporation,
      categories,
      entries,
    } = input;

    const locked = await tx.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT id FROM vehicles
        WHERE id = ${input.vehicleId}::uuid AND is_active AND deleted_at IS NULL
        FOR UPDATE`,
    );
    if (locked.length === 0) {
      throw new BadRequestException(
        `Vehicle with plate number "${dto.vehiclePlate}" not found`,
      );
    }
    const open = await findOpenTicket(tx, input.vehicleId);
    if (open) {
      throw openTicketExists(
        open,
        `This truck already has an open repair, ${open.repairNumber}. Add the new issues there.`,
      );
    }
    // Spec 0029 (child 0005), AC-28: no new ticket (or referral ticket) while VMMS decides
    // whether to retire the truck. Under the truck's lock, like the open ticket check
    await assertNoRetirementWaiting(tx, { vehicleId: input.vehicleId });

    // Spec 0029, AC-5: the fresh VMMS read is applied under the truck's lock, before the
    // odometer floor reads it. A truck under maintenance no longer blocks a ticket
    if (input.fresh) await applyFleetVehicle(tx, input.fresh, new Date());
    // Child 0005, AC-31: never below VMMS's reading (the copy just refreshed, or the last one)
    const truck = await tx.vehicle.findUniqueOrThrow({
      where: { id: input.vehicleId },
      select: { odometer: true },
    });
    const belowVmms = belowVmmsProblem(dto.odometerReading, truck.odometer);

    // Spec 0016, AC-7: the reading may not drop below the truck's last one, and a big jump
    // must be confirmed. Below the last answers first (it names the reading), then below VMMS,
    // then the jump question
    const floor = await vehicleOdometerFloor(tx, input.vehicleId);
    const problem = odometerProblem(
      dto.odometerReading,
      floor,
      this.settings.get('tickets.odometer_jump_warn_km'),
      dto.confirmOdometerJump === true,
    );
    if (dto.odometerReading < floor && problem) throw problem;
    if (belowVmms) throw belowVmms;
    if (problem) throw problem;

    // Spec 0029, AC-8: decided under its lock, so two Admins can't both open a ticket from it
    if (input.referral) await this.lockWaitingReferral(tx, input.referral.id);

    // Spec 0052, AC-45: a new or reactivated driver is written up with the create rows
    const addedDriver = dto.newDriver
      ? await driverForLicense(tx, this.prisma, dto.newDriver)
      : null;
    const driverId = dto.driverId ?? addedDriver?.id ?? null;

    // No mechanic: Open. One or more: Assigned (spec 0016, AC-1)
    const now = new Date();
    const reporter = { userId: user.sub, name: whoName(user) };
    // Spec 0021, AC-5b and AC-3b: CREATED, then MECHANIC_ASSIGNED when it starts Assigned
    const events = [
      createdEvent(),
      ...(input.referral
        ? [referralOpenedEvent(input.referral.workOrderNumber)]
        : []),
      ...(addedDriver
        ? [driverAddedEvent(addedDriver, dto.newDriver?.fromBmsTrip)]
        : []),
      ...(input.mechanicNames.length > 0
        ? [mechanicsChangedEvent('added', input.mechanicNames)]
        : []),
    ];
    const auditRows = events.map((event, i) =>
      auditData(user, event, stampedAt(now, i)),
    );
    // Spec 0030, AC-1: the due date's own audit row sorts 1 ms after the create rows
    const dueRowAt = stampedAt(now, events.length);
    // Spec 0044 AC-38: ids chosen up front so each issue's offers can be written with it
    const issueIds = dto.issues.map(() => randomUUID());
    const ticket = await tx.repairTicket.create({
      data: {
        repairNumber,
        vehicleId: input.vehicleId,
        driverId,
        garageId: input.garageId,
        odometer: dto.odometerReading,
        repairStatus:
          mechanicIds.length > 0 ? RepairStatus.ASSIGNED : RepairStatus.OPEN,
        priority: dto.priority,
        accountType: dto.accountType,
        corporation,
        reportedByUserId: reporter.userId,
        reportedByName: reporter.name,
        // The newest row's time (AC-3b): the due date row written right after (spec 0030)
        lastActivityAt: dueRowAt,
        statusChangedAt: now,
        // Linked issues get a copy of the entry's steps (the CREATED row covers the link, no KNOWLEDGE_LINK)
        issues: {
          create: dto.issues.map((issue, index) => {
            const entry = issue.knowledgeEntryId
              ? entries.get(issue.knowledgeEntryId)
              : undefined;
            return {
              id: issueIds[index],
              // A blank description with a linked entry takes the entry's name (spec 0016, AC-5)
              description: issueDescription(
                categories.get(issue.categoryId)!.name,
                issue.rootCause,
                issue.description,
                entry?.name,
              ),
              categoryId: issue.categoryId,
              knowledgeEntryId: entry?.id ?? null,
              knowledgeVersion: entry?.version ?? null,
              ...(entry
                ? {
                    steps: {
                      create: entry.steps.map((step) => ({
                        position: step.position,
                        text: step.text,
                      })),
                    },
                  }
                : {}),
            };
          }),
        },
        assignments: {
          create: mechanicIds.map((mechanicId) => ({
            mechanicId,
            assignedAt: now,
            assignedByUserId: reporter.userId,
            assignedByName: reporter.name,
          })),
        },
        // Nested so the ticket and its rows are saved together or not at all
        auditLogs: { create: auditRows },
      },
      include: ticketInclude,
    });

    if (input.referral) {
      await tx.referral.update({
        where: { id: input.referral.id },
        data: {
          status: 'OPENED_TICKET',
          repairTicketId: ticket.id,
          decidedByUserId: reporter.userId,
          decidedByName: reporter.name,
          decidedAt: now,
        },
      });
      // Spec 0052, AC-21: the photos copied so far; the copier links the rest. After the due
      // date's row, so the timeline keeps the write order
      await linkReferralPhotos(tx, {
        referralId: input.referral.id,
        ticketId: ticket.id,
        workOrder: input.referral.workOrderNumber,
        at: stampedAt(dueRowAt, 1),
      });
    }
    // Spec 0029, AC-13: VMMS hears of every ticket; one created Assigned sends OPENED with
    // OPEN, then STATUS_UPDATED with ASSIGNED
    await queueVmmsRepairEvent(tx, ticket.id, 'OPENED');
    if (ticket.repairStatus !== RepairStatus.OPEN) {
      await queueVmmsRepairEvent(tx, ticket.id, 'STATUS_UPDATED');
    }
    // Spec 0030, AC-1 / Spec 0048, AC-23: custom date writes MANUAL through the shared helper;
    // otherwise the automatic rule sets it. Before create's own BMS update, which reads dueAt
    // when it is queued, so BMS hears once.
    if (input.customDueAt) {
      await applyManualDueAt(
        tx,
        { id: ticket.id, dueAt: null, dueAtSource: null },
        { dueAt: input.customDueAt, source: 'MANUAL', reason: null },
        user,
        dueRowAt,
        { skipBmsUpdate: true },
      );
    } else {
      await recomputeDueAt(tx, ticket.id, this.settings, {
        trigger: 'CREATE',
        actor: user,
        now,
        at: dueRowAt,
        skipBmsUpdate: true,
      });
    }
    // Spec 0044 AC-38: what the form showed, then the picked fix settles the rest
    for (const [index, issue] of dto.issues.entries()) {
      if (issue.offers?.length) {
        await recordOffers(tx, issueIds[index], issue.offers, reporter.userId);
      }
      await offersOnLink(
        tx,
        issueIds[index],
        issue.knowledgeEntryId ?? null,
        null,
        now,
      );
    }
    // Spec 0044 AC-49: the word repeat link of each new issue
    await matchTicketRepeats(
      tx,
      ticket.id,
      this.settings.get('tickets.repeat_repair_days'),
    );
    // Child 0003, AC-17: BMS gets one update with the ticket as created, Assigned or not
    await queueBmsRepairUpdate(tx, ticket.id, CHANGE_REASON.opened);
    // Spec 0031, AC-1: each mechanic named on create hears of it, in this transaction
    await this.notifications.notify(
      tx,
      reporter,
      mechanicIds.length
        ? [{ type: 'ticket.assigned', ticketId: ticket.id, mechanicIds }]
        : [],
    );

    return { ...ticket, ...(await this.dueFields(tx, ticket.id)) };
  }

  /**
   * Spec 0029, AC-8 and AC-11: the referral a ticket is opened from. Needs `integration.respond`
   * on top of `ticket.create`, must be for the chosen truck, and must still be waiting (checked
   * again under its lock).
   */
  private async referralFor(
    referralId: string,
    vehicleId: string,
    garageId: string,
    ability: AppAbility,
  ) {
    // Spec 0046, Coverage: answering is checked at the new ticket's garage
    if (!atGarage(ability, 'respond', garageId)) {
      throw new ForbiddenException(DENIED);
    }
    const referral = await this.prisma.referral.findUnique({
      where: { id: referralId },
      select: {
        id: true,
        vehicleId: true,
        status: true,
        workOrderNumber: true,
        vehicle: { select: { garageId: true } },
      },
    });
    // Spec 0046: a referral the caller can't see in the list is not found here either
    if (!referral || !inCallerGarages(ability, referral.vehicle.garageId)) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'REFERRAL_NOT_FOUND',
        message: 'This referral was not found.',
      });
    }
    if (referral.vehicleId !== vehicleId) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'REFERRAL_VEHICLE_MISMATCH',
        message: 'This referral is for another truck.',
      });
    }
    if (referral.status !== 'WAITING') throw referralAlreadyDecided();
    return { id: referral.id, workOrderNumber: referralLabel(referral) };
  }

  private async lockWaitingReferral(
    tx: Prisma.TransactionClient,
    referralId: string,
  ) {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM referrals WHERE id = ${referralId}::uuid FOR UPDATE
    `;
    if (rows[0]?.status !== 'WAITING') throw referralAlreadyDecided();
  }

  /**
   * The corporation name to store: the active lookup value for CORPORATE, null for ONLINE, which
   * ignores any corporationId (spec 0016, AC-4).
   */
  private async corporationFor(dto: CreateRepairDto): Promise<string | null> {
    if (dto.accountType !== 'CORPORATE') return null;
    return corporationName(this.prisma, dto.corporationId);
  }

  /** The categories and entries the new issues point at; 400 when one is missing or not active. */
  private async issueSources(dto: CreateRepairDto) {
    const categoryIds = [...new Set(dto.issues.map((i) => i.categoryId))];
    const entryIds = [
      ...new Set(
        dto.issues.flatMap((i) =>
          i.knowledgeEntryId ? [i.knowledgeEntryId] : [],
        ),
      ),
    ];
    const [categoryRows, entryRows] = await Promise.all([
      this.prisma.issueCategory.findMany({
        where: { id: { in: categoryIds }, isActive: true },
      }),
      this.prisma.knowledgeEntry.findMany({
        where: { id: { in: entryIds }, status: KnowledgeEntryStatus.ACTIVE },
        include: { steps: { orderBy: { position: 'asc' } } },
      }),
    ]);
    if (categoryRows.length !== categoryIds.length) {
      throw new BadRequestException(
        'A chosen system is no longer available. Pick another one.',
      );
    }
    if (entryRows.length !== entryIds.length) {
      throw new BadRequestException(
        'A chosen common issue is no longer available. Pick another one, or choose Other.',
      );
    }
    return {
      categories: new Map(categoryRows.map((c) => [c.id, c])),
      entries: new Map(entryRows.map((e) => [e.id, e])),
    };
  }

  // ── List repair tickets ──────────────────────────────────────────────────

  /** "NCX3359" finds "NCX 3359": ids of trucks whose plate, spaces removed, holds the search, spaces removed. */
  private async platesIgnoringSpaces(search: string): Promise<string[]> {
    const squeezed = search.replace(/\s+/g, '');
    if (!squeezed) return [];
    const like = `%${squeezed.replace(/[\\%_]/g, '\\$&')}%`;
    const rows = await this.prisma.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT id FROM vehicles WHERE replace(plate_number, ' ', '') ILIKE ${like}`,
    );
    return rows.map((r) => r.id);
  }

  async findAll(
    query: FindRepairsQueryDto,
    ability: AppAbility,
    sub = '',
    now = new Date(),
  ) {
    const {
      search,
      status,
      stage,
      garageId,
      overdue,
      truckRemoved,
      mechanicId,
    } = query;
    const stageFilter =
      stage === undefined ? undefined : stageWhere(stage, now);
    // Spec 0027, AC-4: a preset narrows the list; checked before the scope so a bad one always answers
    const view =
      query.view === undefined
        ? undefined
        : readView(query.view, {
            sub,
            ability,
            inRoster:
              query.view === 'mine' && (await isInRoster(this.prisma, sub)),
          });
    const scope = readableTickets(ability);
    if (!scope) return { data: [], total: 0 };

    // A preset brings its own statuses (Done is Closed); a status asked for applies on top of it
    const where: Prisma.RepairTicketWhereInput = {
      repairStatus: status ?? (view ? undefined : { in: OPEN_STATUSES }),
    };

    if (search) {
      const byPlate = await this.platesIgnoringSpaces(search);
      where.OR = [
        { repairNumber: { contains: search, mode: 'insensitive' } },
        { vehicle: { plateNumber: { contains: search, mode: 'insensitive' } } },
        ...(byPlate.length ? [{ vehicleId: { in: byPlate } }] : []),
        { driver: { name: { contains: search, mode: 'insensitive' } } },
      ];
    }

    // A filter inside the caller's scope, never a way around it
    if (mechanicId) where.assignments = { some: { mechanicId } };

    // The scope goes first; overdue only ever matches open tickets, whatever status was asked for
    where.AND = [
      scope,
      // Spec 0046, AC-12: the picked garage, except on the views of the caller's own work
      ...(garageId && followsPicker(view)
        ? [pickedTicketWhere(ability, garageId)]
        : []),
      ...(view ? [viewWhere(view, sub)] : []),
      ...(stageFilter ? [stageFilter] : []),
      ...(overdue ? [lateTicketWhere(now)] : []),
      // Spec 0029, AC-35: like overdue, only ever open tickets
      ...(truckRemoved
        ? [
            { repairStatus: { in: OPEN_STATUSES } },
            { vehicle: { isActive: false } },
          ]
        : []),
    ];

    // Neither page nor limit: every row, as the dashboard expects. One of them: the other defaults
    const paged = query.page !== undefined || query.limit !== undefined;
    const page = query.page ?? 1;
    const limit = query.limit ?? LIST_PAGE_SIZE;

    // Spec 0049, AC-20: On hold sorts late first, then the oldest hold. The sort reads the open
    // hold, which an orderBy can't, so the (small) view is sorted here and paged after
    if (view === 'onhold' && !query.sort) {
      const all = await this.prisma.repairTicket.findMany({
        where,
        include: ticketInclude,
      });
      const rows = sortOnHold(all, now);
      return {
        data: (paged ? rows.slice((page - 1) * limit, page * limit) : rows).map(
          (t) => this.formatTicket(t, ability),
        ),
        total: rows.length,
      };
    }

    const [total, tickets] = await Promise.all([
      this.prisma.repairTicket.count({ where }),
      this.prisma.repairTicket.findMany({
        where,
        include: ticketInclude,
        // Most urgent first; id last so pages never repeat or skip a row
        orderBy: query.sort
          ? repairSortOrder(query.sort, query.dir)
          : status === RepairStatus.FOR_VERIFICATION || view === 'signoff'
            ? // Spec 0015, AC-9: oldest waiting first
              [{ statusChangedAt: 'asc' }, { id: 'asc' }]
            : [
                { dueAt: { sort: 'asc', nulls: 'last' } },
                { createdAt: 'desc' },
                { id: 'desc' },
              ],
        ...(paged && { skip: (page - 1) * limit, take: limit }),
      }),
    ]);

    return {
      data: tickets.map((t) => this.formatTicket(t, ability)),
      total,
    };
  }

  // ── Repair history (closed + cancelled) ──────────────────────────────────

  async findHistory(query: HistoryQueryDto, ability: AppAbility, sub = '') {
    const { search, status, garageId, verifiedBy, page, limit } = query;
    const { from, to } = parseRange(query.from, query.to);
    const hideCosts = !visibleCostFields(ability).has('totalCost');
    const scope = readableTickets(ability);
    if (!scope) {
      return {
        data: [],
        total: 0,
        summary: { finished: 0, closed: 0, cancelled: 0, spend: null },
        verifiers: [],
      };
    }

    // One where for rows, count and summary, so a tile never disagrees with the list
    // `mechanic=me` sits inside the scope, never a way around it: the caller's own finished work
    const where: Prisma.RepairTicketWhereInput = {
      AND: [scope, ...(query.mechanic === 'me' ? [assignedTo(sub)] : [])],
      repairStatus: status ?? { in: FINISHED_STATUSES },
    };

    // Spec 0042, AC-18: tickets whose issues are close in meaning join the word matches; null
    // when AI is unusable, so the search stays words only
    const byMeaning = search
      ? await this.meaning?.tickets(search).catch(() => null)
      : null;
    if (search) {
      const byPlate = await this.platesIgnoringSpaces(search);
      where.OR = [
        { repairNumber: { contains: search, mode: 'insensitive' } },
        { vehicle: { plateNumber: { contains: search, mode: 'insensitive' } } },
        ...(byPlate.length ? [{ vehicleId: { in: byPlate } }] : []),
        { driver: { name: { contains: search, mode: 'insensitive' } } },
        ...(byMeaning?.length ? [{ id: { in: byMeaning } }] : []),
      ];
    }

    // Spec 0046, AC-12: the picked garage; one the caller doesn't have gives nothing
    if (garageId) Object.assign(where, pickedTicketWhere(ability, garageId));
    if (verifiedBy) where.verifiedByUserId = verifiedBy;
    if (from || to)
      where.closedAt = { ...(from && { gte: from }), ...(to && { lt: to }) };

    // With a search, an exact repair number or plate ranks first, then the date order; the page
    // is cut from that order and its rows are read after
    let pageIds: string[] | null = null;
    const exact = new Set<string>();
    if (search) {
      const needle = search.trim().toLowerCase();
      const found = await this.prisma.repairTicket.findMany({
        where,
        select: {
          id: true,
          repairNumber: true,
          vehicle: { select: { plateNumber: true } },
        },
        orderBy: [
          { closedAt: { sort: 'desc', nulls: 'last' } },
          { id: 'desc' },
        ],
      });
      for (const f of found)
        if (
          f.repairNumber.toLowerCase() === needle ||
          f.vehicle.plateNumber.toLowerCase() === needle
        )
          exact.add(f.id);
      const ordered = [
        ...found.filter((f) => exact.has(f.id)),
        ...found.filter((f) => !exact.has(f.id)),
      ].map((f) => f.id);
      pageIds =
        page !== undefined && limit !== undefined
          ? ordered.slice((page - 1) * limit, page * limit)
          : ordered;
    }
    const meaningSet = new Set(byMeaning ?? []);

    const [rawTickets, groups, verifierGroups] = await Promise.all([
      this.prisma.repairTicket.findMany({
        where: pageIds ? { AND: [where, { id: { in: pageIds } }] } : where,
        select: {
          id: true,
          repairNumber: true,
          repairStatus: true,
          createdAt: true,
          updatedAt: true,
          closedAt: true,
          cancellationReason: true,
          isUnlocked: true,
          totalCost: true,
          verifiedByUserId: true,
          verifiedByName: true,
          verifiedAt: true,
          vehicleId: true,
          vehicle: { select: { plateNumber: true, model: true } },
          driver: { select: { name: true } },
          garage: { select: { id: true, name: true } },
          issues: {
            orderBy: issueInclude.orderBy,
            select: { description: true },
          },
          assignments: {
            orderBy: { assignedAt: 'asc' },
            select: {
              mechanic: {
                select: {
                  id: true,
                  name: true,
                  garage: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
        orderBy: [
          { closedAt: { sort: 'desc', nulls: 'last' } },
          { id: 'desc' },
        ],
        ...(!pageIds &&
          page !== undefined &&
          limit !== undefined && { skip: (page - 1) * limit, take: limit }),
      }),
      this.prisma.repairTicket.groupBy({
        by: ['repairStatus'],
        where,
        _count: { _all: true },
        _sum: { totalCost: true },
      }),
      // Feature 23: the "Verified by" filter options. Scope only, never the other
      // filters, so the list stays put while someone narrows the table.
      this.prisma.repairTicket.groupBy({
        by: ['verifiedByUserId', 'verifiedByName'],
        where: {
          AND: [scope],
          repairStatus: RepairStatus.CLOSED,
          verifiedByUserId: { not: null },
        },
        _max: { verifiedAt: true },
      }),
    ]);

    if (pageIds) {
      const place = new Map(pageIds.map((id, i) => [id, i]));
      rawTickets.sort((a, b) => place.get(a.id)! - place.get(b.id)!);
    }
    const tickets = rawTickets;

    // Spec 0033, AC-5: who closed a verifierless row by override, in one read for the page
    const closers = await this.overrideClosers(
      tickets
        .filter(
          (t) => t.repairStatus === RepairStatus.CLOSED && !t.verifiedByUserId,
        )
        .map((t) => t.id),
    );

    const closedGroup = groups.find(
      (g) => g.repairStatus === RepairStatus.CLOSED,
    );
    const closed = closedGroup?._count._all ?? 0;
    const cancelled =
      groups.find((g) => g.repairStatus === RepairStatus.CANCELLED)?._count
        ._all ?? 0;

    const data = tickets.map((t) => {
      const row = {
        id: t.id,
        repairNumber: t.repairNumber,
        status: t.repairStatus,
        // Spec 0036, AC-8: the plate opens the truck history
        vehicleId: t.vehicleId,
        vehiclePlate: t.vehicle.plateNumber,
        vehicleModel: t.vehicle.model,
        // Spec 0029, AC-12: null on a ticket opened from a VMMS referral
        driverName: t.driver?.name ?? null,
        garageLocation: t.garage.name,
        garage: { id: t.garage.id, name: t.garage.name },
        // Spec 0035 child 0002: the phone's "Checked by you" rows, same shape as the ticket list
        issueDescription: t.issues.map((i) => i.description).join(', '),
        mechanics: t.assignments.map((a) => ({
          id: a.mechanic.id,
          name: a.mechanic.name,
          homeGarage: a.mechanic.garage ?? null,
        })),
        createdAt: t.createdAt.toISOString(),
        updatedAt: t.updatedAt.toISOString(),
        closedAt: t.closedAt?.toISOString() ?? null,
        cancellationReason: t.cancellationReason,
        isUnlocked: t.isUnlocked,
        verifiedByName: t.verifiedByName,
        verifiedAt: t.verifiedAt?.toISOString() ?? null,
        // Spec 0033, AC-5: an override closed it, and the Admin's name (null otherwise)
        closedByOverride: closers.has(t.id),
        closedByOverrideName: closers.get(t.id) ?? null,
        // Spec 0042, AC-18: a ticket found only by meaning says so
        ...(search && {
          matchedBy:
            meaningSet.has(t.id) && !wordHit(t, search) ? 'MEANING' : 'WORDS',
        }),
      };
      return {
        ...row,
        totalCost:
          hideCosts || t.totalCost == null ? null : Number(t.totalCost),
      };
    });

    return {
      data,
      total: closed + cancelled,
      summary: {
        finished: closed + cancelled,
        closed,
        cancelled,
        // An aggregate of costs, so it follows the same key
        spend: hideCosts ? null : Number(closedGroup?._sum.totalCost ?? 0),
      },
      verifiers: verifierOptions(verifierGroups),
      ...(search && { meaning: byMeaning !== null && byMeaning !== undefined }),
    };
  }

  /**
   * Spec 0033, AC-5: per closed ticket with no verifier, the name of the Admin whose override
   * closed it: the ticket's newest STATUS_OVERRIDE row, when that row moved it into Closed.
   */
  private async overrideClosers(ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.auditLog.findMany({
      where: { repairTicketId: { in: ids }, action: 'STATUS_OVERRIDE' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { repairTicketId: true, ...overrideRowSelect },
    });
    const out = new Map<string, string>();
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row.repairTicketId || seen.has(row.repairTicketId)) continue;
      seen.add(row.repairTicketId);
      if (overrideAfter(row) === RepairStatus.CLOSED) {
        out.set(row.repairTicketId, row.actorName ?? row.actorEmail ?? '');
      }
    }
    return out;
  }

  // ── Single repair ticket ─────────────────────────────────────────────────

  async findOne(id: string, ability: AppAbility) {
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id },
      include: ticketInclude,
    });

    if (!ticket) throw new NotFoundException('Repair ticket not found');

    // ticket.view reads only assigned tickets; ticket.view_all reads every one in its garages
    assertTicketReadable(
      ability,
      ticket,
      'You are not assigned to this repair ticket',
    );

    return this.present(ticket, ability);
  }

  // ── Update repair status ─────────────────────────────────────────────────

  async updateStatus(
    id: string,
    dto: UpdateRepairStatusDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id },
      include: {
        assignments: ownerInclude,
        issues: true,
        repairParts: { select: { id: true }, take: 1 },
      },
    });

    // AC-3a: the first failing check answers, in this order
    if (!ticket) throw new NotFoundException('Repair ticket not found');

    if (ticket.updatedAt.toISOString() !== dto.lastUpdatedAt) {
      throw new ConflictException(STALE_TICKET);
    }

    const from = ticket.repairStatus;
    // AC-4: an unlocked finished ticket saved with its own status keeps today's save
    if (from === dto.status && isFinished(from) && ticket.isUnlocked) {
      // This is Lock ticket, shown only to people who may unlock it (spec 0004, AC-31)
      assertTicketAction(ability, ticket, 'unlock');
      return this.saveUnlocked(ticket, dto, user, ability);
    }

    const move = findMove(from, dto.status);
    if (!move || move.trigger !== 'status') {
      throw invalidTransition(ticket, dto.status, ability);
    }

    if (!mayMake(move, ability, ticket)) {
      const selfVerify =
        move.right === 'verify' &&
        ability.can('ticket.verify', 'Permission') &&
        ticket.assignments.some((a) => a.mechanic.authUserId === user.sub);
      throw new ForbiddenException(
        selfVerify
          ? "Someone else must verify work on a ticket you're assigned to."
          : "You can't make this move on this ticket.",
      );
    }

    // The values the move needs, last (AC-3a)
    const remarks = dto.remarks?.trim() || null;
    const reason = dto.cancellationReason?.trim() || null;
    if (
      move.needs?.includes('remarks') &&
      (!remarks || remarks.length < 5 || remarks.length > 500)
    ) {
      throw new BadRequestException('Say what needs fixing.');
    }
    if (move.needs?.includes('cancellationReason') && !reason) {
      throw new BadRequestException('A cancellation reason is required');
    }
    // Spec 0015, AC-5: the close can require costs, counting any sent with this request
    if (
      move.to === RepairStatus.CLOSED &&
      this.settings.get('tickets.require_costs_to_close') &&
      !hasCosts(ticket) &&
      !(
        ability.can('editCosts', subject('RepairTicket', ticket)) &&
        (dto.partsCost != null || dto.laborCost != null)
      )
    ) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'COSTS_REQUIRED',
        message: 'Add the costs before closing this ticket.',
      });
    }
    // Spec 0029 (child 0005), AC-31: the closing reading is at least the opening one
    const closing =
      move.to === RepairStatus.CLOSED ? dto.closingOdometer : undefined;
    const closingProblem = closingOdometerProblem(closing, ticket.odometer);
    if (closingProblem) throw closingProblem;
    // Child 0005, AC-28: a close as beyond repair, with its reason, on a truck VMMS knows
    const beyondRepair =
      move.to === RepairStatus.CLOSED && dto.closeOutcome === 'BEYOND_REPAIR'
        ? await this.beyondRepairCheck(
            ticket,
            dto.beyondRepairReason,
            ability,
            dto.estimatedRepairCost,
          )
        : null;
    // Spec 0007, AC-31 kept exactly (AC-11): "What fixed it" for every issue, while the
    // knowledge base is on (spec 0012, AC-15)
    const resolutions =
      move.needs?.includes('resolutions') &&
      this.settings.isModuleOn('knowledge')
        ? checkResolutions(ticket.issues, dto.resolutions)
        : null;

    // One clock reading for the audit row, lastActivityAt and the close fields
    const now = new Date();
    const costs = this.costData(ticket, dto, ability);
    // Spec 0010, AC-6: money changed with a move gets its own row, the move's stamped 1 ms later
    const costChange = this.statusCostEvent(ticket, costs);
    const moveAt = costChange.changes.length
      ? new Date(now.getTime() + 1)
      : now;
    const data: Prisma.RepairTicketUpdateManyMutationInput = {
      ...costs,
      ...(move.to === RepairStatus.CANCELLED && { cancellationReason: reason }),
      // Send back's comment lives only in its audit row (AC-8); other moves keep the latest remark
      ...(remarks && !move.needs?.includes('remarks') && { remarks }),
      ...(closing !== undefined && { closingOdometer: closing }),
    };
    const issues = resolutions
      ? ticket.issues.map((issue) => ({
          id: issue.id,
          data: resolutionData(
            resolutions.get(issue.id)!,
            !!issue.knowledgeEntryId,
            now,
          ),
        }))
      : [];

    const { updated, clockSwitched } = await this.prisma.$transaction(
      async (tx) => {
        const clocks = await applyStatusMove(
          tx,
          ticket,
          move,
          user,
          move.to === RepairStatus.CANCELLED ? reason : remarks,
          now,
          // Spec 0018, AC-7: the photo rules run last, under the row lock the move takes
          {
            data,
            issues,
            auditAt: moveAt,
            photoRules: this.photoSwitches(),
            repeatRule: this.repeatRule(),
            tidy:
              this.settings.isModuleOn('ai') &&
              this.settings.get('ai.note_tidy'),
            // Spec 0039: the caller's clock
            clock: {
              rules: {
                shiftEndMinutes: this.settings.get('timelog.shift_end'),
                overtimeHours: this.settings.get('timelog.overtime_max_hours'),
              },
              statusChangedAt: ticket.statusChangedAt,
              at: dto.clockAt ? new Date(dto.clockAt) : undefined,
              entryId: dto.clockEntryId,
              source:
                dto.clockSource ?? (dto.clockEntryId ? 'PHONE' : 'SYSTEM'),
            },
            // The retirement row sorts 1 ms after the move's own
            ...(beyondRepair && {
              beyondRepair,
              activityAt: new Date(moveAt.getTime() + 1),
            }),
          },
        );
        if (costChange.changes.length) {
          await tx.auditLog.create({
            data: { repairTicketId: id, ...auditData(user, costChange, now) },
          });
        }
        // Spec 0044 AC-33: the one tap reason, saved with the move
        for (const issue of ticket.issues) {
          const r = resolutions?.get(issue.id);
          if (
            r?.followedKnownFix === false &&
            r.notFollowedReason &&
            issue.knowledgeEntryId
          ) {
            await saveNotFollowed(tx, {
              issueId: issue.id,
              entryId: issue.knowledgeEntryId,
              entryVersion: issue.knowledgeVersion ?? 1,
              reason: r.notFollowedReason,
              note: null,
              author: {
                createdById: user.sub,
                createdByName: user.name ?? null,
                createdByEmail: user.email,
              },
            });
          }
        }
        // Spec 0031: the move's notification, queued by applyStatusMove
        await this.notifications.notify(tx, personActor(user));
        const updated = await tx.repairTicket.findUniqueOrThrow({
          where: { id },
          include: ticketInclude,
        });
        // Spec 0039, AC-2: the clock Start work ended on another truck, for "Paused ABC 1234"
        const other = clocks?.switched
          ? await tx.repairTicket.findUnique({
              where: { id: clocks.switched.ticketId },
              select: { vehicle: { select: { plateNumber: true } } },
            })
          : null;
        return {
          updated,
          clockSwitched: clocks?.switched
            ? { ...clocks.switched, plate: other?.vehicle.plateNumber ?? null }
            : null,
        };
      },
    );

    this.logger.log(
      `Repair ticket ${ticket.repairNumber} status updated to ${move.to} by ${user.email} (${move.id})`,
    );

    return { ...(await this.present(updated, ability)), clockSwitched };
  }

  // ── Admin status override (spec 0033) ───────────────────────────────────

  /**
   * AC-3 and AC-11: moves the ticket to any of the six core statuses with a reason, outside the
   * transition table, through applyStatusMove's override option. The mechanic rule is checked
   * there, under the row lock; a failure rolls everything back.
   */
  async overrideStatus(
    id: string,
    dto: StatusOverrideDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id },
      include: { assignments: ownerInclude },
    });
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    // View scoped like every ticket write: the caller must be able to read it
    if (!ability.can('read', subject('RepairTicket', ticket))) {
      throw new ForbiddenException(
        'You are not assigned to this repair ticket',
      );
    }
    assertTicketAction(ability, ticket, 'overrideStatus');

    const from = ticket.repairStatus;
    if (dto.expectedStatus !== from) throw statusChanged();
    if (dto.status === from) throw sameStatus();

    const reason = dto.reason.trim();
    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      // Spec 0033, AC-12: a reopen keeps the truck to one open ticket. It locks the truck before
      // applyStatusMove locks the ticket, create's order, so the two can't both pass
      await reopenGuard(tx, ticket, dto.status);
      // Spec 0029 (child 0005), AC-28: a ticket waiting on VMMS's retirement decision can't reopen
      if (isFinished(from) && !isFinished(dto.status)) {
        await assertNoRetirementWaiting(tx, { repairTicketId: ticket.id });
      }
      await applyStatusMove(
        tx,
        ticket,
        overrideMove(from, dto.status),
        user,
        reason,
        now,
        { override: { reason }, repeatRule: this.repeatRule() },
      );
      // Spec 0033, AC-7: the override's notices, queued by applyStatusMove
      await this.notifications.notify(tx, personActor(user));
      return tx.repairTicket.findUniqueOrThrow({
        where: { id },
        include: ticketInclude,
      });
    });

    this.logger.log(
      `Repair ticket ${ticket.repairNumber} status overridden from ${from} to ${dto.status} by ${user.email}`,
    );

    return this.present(updated, ability);
  }

  /**
   * Spec 0029 (child 0005), AC-28: the reason (5 to 500), a truck linked to VMMS, and no earlier
   * retirement request on this ticket (one per ticket; a reopened one closes as repaired).
   */
  private async beyondRepairCheck(
    ticket: { id: string; vehicleId: string },
    rawReason: string | undefined,
    ability: AppAbility,
    estimatedRepairCost?: number,
  ): Promise<{ reason: string; estimatedRepairCost: number | null }> {
    // Spec 0029 (child 0005), AC-28: whoever verifies the repair (Chief Mechanic or Admin) may
    // close it as beyond repair; the close move itself already takes the verify right
    if (!ability.can('ticket.verify', 'Permission')) {
      throw new ForbiddenException(DENIED);
    }
    const reason = rawReason?.trim() ?? '';
    if (reason.length < 5 || reason.length > 500) {
      throw new BadRequestException(
        'Say why the truck is beyond repair, in 5 to 500 characters.',
      );
    }
    const [truck, asked] = await Promise.all([
      this.prisma.vehicle.findUniqueOrThrow({
        where: { id: ticket.vehicleId },
        select: { vmmsVehicleId: true },
      }),
      this.prisma.retirementRequest.findUnique({
        where: { repairTicketId: ticket.id },
        select: { status: true },
      }),
    ]);
    if (!truck.vmmsVehicleId) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'TRUCK_NOT_IN_VMMS',
        message: "VMMMS doesn't know this truck, so it can't retire it.",
      });
    }
    if (asked) {
      throw new ConflictException({
        statusCode: 409,
        code: 'RETIREMENT_ALREADY_ASKED',
        message: 'VMMMS was already asked to retire the truck for this ticket.',
      });
    }
    return { reason, estimatedRepairCost: estimatedRepairCost ?? null };
  }

  /** Spec 0038, 0004 AC-41: the approval settings, read at each close and for its preview. */
  outsourceApprovalPolicy(): ApprovalPolicy {
    return {
      threshold: this.settings.get('outsource.approvalThreshold'),
      overAuthorizedPercent: this.settings.get(
        'outsource.overAuthorizedPercent',
      ),
    };
  }

  /** Spec 0029 (child 0005), AC-29: the repeat repair settings, read at each close. */
  repeatRule(): RepeatRule {
    return {
      count: this.settings.get('repairs.repeatCount'),
      windowDays: this.settings.get('repairs.repeatWindowDays'),
    };
  }

  /** Cost fields sent with a status body; ignored without ticket.costs.edit (spec 0011, AC-11). */
  private costData(
    ticket: RepairTicket,
    dto: UpdateRepairStatusDto,
    ability: AppAbility,
  ): Prisma.RepairTicketUpdateManyMutationInput {
    if (!ability.can('editCosts', subject('RepairTicket', ticket))) return {};
    if (dto.partsCost === undefined && dto.laborCost === undefined) return {};
    const parts = dto.partsCost ?? ticket.partsCost;
    const labor = dto.laborCost ?? ticket.laborCost;
    return {
      ...(dto.partsCost !== undefined && { partsCost: dto.partsCost }),
      ...(dto.laborCost !== undefined && { laborCost: dto.laborCost }),
      // Spec 0038, AC-6: the shop cost stays in the total
      totalCost: ticketTotal(parts, labor, ticket.outsourcedCost),
    };
  }

  /** The COST_UPDATE row for a status body's costs; its changes are empty when none differ. */
  private statusCostEvent(
    ticket: RepairTicket,
    costs: Prisma.RepairTicketUpdateManyMutationInput,
    note: string | null = null,
  ): AuditEventData {
    const before = storedCosts(ticket);
    const after = (value: unknown, stored: number | null) =>
      value === undefined ? stored : Number(value);
    return costEvent(
      before,
      {
        partsCost: after(costs.partsCost, before.partsCost),
        laborCost: after(costs.laborCost, before.laborCost),
        outsourcedCost: before.outsourcedCost,
        totalCost: after(costs.totalCost, before.totalCost),
        isLumpSum: before.isLumpSum,
      },
      note,
    );
  }

  /**
   * AC-4: an unlocked finished ticket saved with its own status. No move: the fields are saved
   * and the ticket locks again, through the same stale check. Spec 0021, AC-1 to AC-3b: it writes
   * COST_UPDATE, TICKET_EDITED and LOCKED rows, in that order, in the same transaction.
   */
  private async saveUnlocked(
    ticket: RepairTicket,
    dto: UpdateRepairStatusDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    const remarks = dto.remarks?.trim() || null;
    const reason = dto.cancellationReason?.trim() || null;
    const costs = this.costData(ticket, dto, ability);
    const note = ticket.isUnlocked ? ticket.unlockReason : null;

    const events = [
      this.statusCostEvent(ticket, costs, note),
      closedTicketTextEvent(
        {
          remarks: ticket.remarks,
          cancellationReason: ticket.cancellationReason,
        },
        {
          remarks: remarks ?? ticket.remarks,
          cancellationReason: reason ?? ticket.cancellationReason,
        },
        note,
      ),
      ticket.isUnlocked ? lockedEvent() : null,
    ].filter((e): e is AuditEventData => !!e && e.changes.length > 0);

    const now = new Date();
    const rows = events.map((event, i) => ({
      repairTicketId: ticket.id,
      ...auditData(user, event, stampedAt(now, i)),
    }));

    const updated = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.repairTicket.updateMany({
        where: { id: ticket.id, updatedAt: ticket.updatedAt },
        data: {
          ...costs,
          ...(remarks && { remarks }),
          ...(reason && { cancellationReason: reason }),
          isUnlocked: false,
          updatedAt: now,
          // The newest row's time; unchanged when nothing is written (AC-3b)
          ...(rows.length > 0 && {
            lastActivityAt: rows[rows.length - 1].createdAt,
          }),
        },
      });
      if (count === 0) throw new ConflictException(STALE_TICKET);
      for (const data of rows) await tx.auditLog.create({ data });
      return tx.repairTicket.findUniqueOrThrow({
        where: { id: ticket.id },
        include: ticketInclude,
      });
    });
    return this.present(updated, ability);
  }

  // ── Known fix on an issue (spec 0007, AC-27 to AC-29) ───────────────────

  /**
   * Link, relink or unlink one issue's knowledge entry. The checklist is replaced by a copy of the
   * new entry's steps, with a KNOWLEDGE_LINK audit row and the ticket's updatedAt touched, in one
   * transaction.
   */
  async linkKnowledge(
    id: string,
    issueId: string,
    dto: LinkIssueKnowledgeDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    // The route's keys belong to no module, so the knowledge switch is checked here (AC-11)
    if (!this.settings.isModuleOn('knowledge')) {
      throw new ModuleDisabledException('knowledge');
    }
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id },
      include: {
        assignments: ownerInclude,
        issues: { include: { knowledgeEntry: { select: { name: true } } } },
      },
    });
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    workAccess(ability, ticket);
    const issue = ticket.issues.find((i) => i.id === issueId);
    if (!issue) throw new NotFoundException('Issue not found on this ticket');
    if (!LINKABLE_STATUSES.includes(ticket.repairStatus)) {
      throw new BadRequestException(
        'A known fix can only be changed while the ticket is Assigned or In progress.',
      );
    }
    if (ticket.updatedAt.toISOString() !== dto.lastUpdatedAt) {
      throw new ConflictException(STALE_TICKET);
    }
    if (dto.refresh && dto.knowledgeEntryId !== issue.knowledgeEntryId) {
      throw new BadRequestException(
        'Update checklist only refreshes the guide this issue already follows.',
      );
    }

    const entry = dto.knowledgeEntryId
      ? await this.prisma.knowledgeEntry.findFirst({
          where: {
            id: dto.knowledgeEntryId,
            status: KnowledgeEntryStatus.ACTIVE,
          },
          include: { steps: { orderBy: { position: 'asc' } } },
        })
      : null;
    if (dto.knowledgeEntryId && !entry) {
      throw new BadRequestException(
        'This known fix is no longer available. Pick another one.',
      );
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      // The stale check again inside the transaction: only the loaded updatedAt may move on
      const { count } = await tx.repairTicket.updateMany({
        where: { id, updatedAt: ticket.updatedAt },
        data: { updatedAt: now, lastActivityAt: now },
      });
      if (count === 0) throw new ConflictException(STALE_TICKET);

      // Spec 0042, AC-11: Use this fix on an AI suggestion stamps it accepted, or answers 409
      if (dto.suggestionId) {
        await acceptSuggestion(tx, {
          suggestionId: dto.suggestionId,
          issueId,
          entryId: entry?.id ?? null,
          embedModel: this.embeddings.model,
          user,
          now,
        });
      }

      // Spec 0023, AC-14: the checklist lock moves before the steps are replaced, so an Edit
      // steps dialog opened before this relink gets 409, and a running save finishes first
      await tx.repairIssue.update({
        where: { id: issueId },
        data: { checklistVersion: { increment: 1 } },
      });
      await tx.repairIssueStep.deleteMany({
        where: { repairIssueId: issueId },
      });
      await tx.repairIssue.update({
        where: { id: issueId },
        data: {
          knowledgeEntryId: entry?.id ?? null,
          knowledgeVersion: entry?.version ?? null,
          // Spec 0035 child 0002: another known fix is other work, so the verifier's mark goes
          ...NO_REVIEW,
          ...(entry && !issue.categoryId
            ? { categoryId: entry.categoryId }
            : {}),
          steps: entry
            ? {
                create: entry.steps.map((s) => ({
                  position: s.position,
                  text: s.text,
                })),
              }
            : undefined,
        },
      });
      await tx.auditLog.create({
        data: {
          repairTicketId: id,
          ...auditData(
            user,
            knowledgeLinkEvent(
              issueId,
              issue.knowledgeEntry?.name ?? null,
              entry?.name ?? null,
            ),
            now,
          ),
        },
      });
      await offersOnLink(
        tx,
        issueId,
        entry?.id ?? null,
        issue.knowledgeEntryId,
        now,
      );
      // Spec 0044 AC-49: a link change re-checks the repeat link
      await matchRepeat(
        tx,
        issueId,
        this.settings.get('tickets.repeat_repair_days'),
        'link',
      );
      // Spec 0030, AC-5: link, relink and unlink change the issue's hours
      await recomputeDueAt(tx, id, this.settings, {
        trigger: 'KNOWN_FIX',
        actor: user,
        now,
        at: stampedAt(now, 1),
      });
      // Spec 0031: a moved due date, queued by setDueAt
      await this.notifications.notify(tx, personActor(user));
      return tx.repairTicket.findUniqueOrThrow({
        where: { id },
        include: ticketInclude,
      });
    });

    // Spec 0042, AC-6: a link change asks for fresh suggestions; never awaited
    void this.embeddings.suggestAgainInBackground(id);
    this.logger.log(
      `Known fix on ${ticket.repairNumber} issue ${issueId} set to ${entry?.name ?? 'none'} by ${user.email}`,
    );
    return this.present(updated, ability);
  }

  /**
   * Tick or untick one copied step while In progress. Never touches the ticket's updatedAt
   * (AC-28). Spec 0021, AC-4 and AC-5: the checks, a conditional update, the STEP_CHECKED or
   * STEP_UNCHECKED row and lastActivityAt run in one transaction; a tick that changes nothing
   * writes nothing, so two ticks at once leave exactly one row.
   */
  async checkStep(
    id: string,
    issueId: string,
    stepId: string,
    dto: CheckIssueStepDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const ticket = await tx.repairTicket.findUnique({
        where: { id },
        include: { assignments: ownerInclude },
      });
      if (!ticket) throw new NotFoundException('Repair ticket not found');
      workAccess(ability, ticket);
      if (ticket.repairStatus !== RepairStatus.IN_PROGRESS) {
        throw new BadRequestException(
          'Steps can only be ticked while the ticket is In progress.',
        );
      }
      const step = await tx.repairIssueStep.findFirst({
        where: {
          id: stepId,
          repairIssue: { id: issueId, repairTicketId: id },
        },
      });
      if (!step) throw new NotFoundException('Step not found on this ticket');

      // Only a real change matches: a second tick waits on the row lock, then counts 0
      const now = new Date();
      const { count } = await tx.repairIssueStep.updateMany({
        where: {
          id: stepId,
          checkedAt: dto.checked ? null : { not: null },
        },
        data: dto.checked
          ? {
              checkedAt: tickedAt(dto.at, ticket.workStartedAt, now),
              checkedByEmail: user.email,
            }
          : { checkedAt: null, checkedByEmail: null },
      });
      if (count > 0) {
        // Spec 0035 child 0002: a tick changes the work, so the verifier's mark goes
        await clearIssueReviews(tx, [issueId]);
        await tx.auditLog.create({
          data: {
            repairTicketId: id,
            ...auditData(user, stepTickEvent(dto.checked, step, issueId), now),
          },
        });
        // A tick never touches updatedAt (spec 0014)
        await touchActivity(tx, id, now);
      }
      return tx.repairIssueStep.findUniqueOrThrow({ where: { id: stepId } });
    });
    return {
      id: updated.id,
      position: updated.position,
      text: updated.text,
      checkedAt: updated.checkedAt,
      checkedByEmail: updated.checkedByEmail,
    };
  }

  // ── Update costs (dedicated endpoint) ────────────────────────────────────

  // ticket.costs.edit is checked by the route's guard
  /** AC-24: a part may only name a line of a fix linked on this ticket (400 otherwise). */
  private async assertFixParts(ticketId: string, lineIds: string[]) {
    const wanted = [...new Set(lineIds)];
    if (wanted.length === 0) return;
    const found = await this.prisma.knowledgeEntryPart.count({
      where: {
        id: { in: wanted },
        entry: { issues: { some: { repairTicketId: ticketId } } },
      },
    });
    if (found !== wanted.length) {
      throw new BadRequestException(
        "A part names a line that is not on this ticket's linked guides.",
      );
    }
  }

  async updateCosts(
    id: string,
    dto: UpdateCostsDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id },
      include: { repairParts: true },
    });

    if (!ticket) throw new NotFoundException('Repair ticket not found');
    // Spec 0046, AC-3: the key alone is not enough; the ticket must be in the caller's garages
    assertTicketAction(ability, ticket, 'editCosts');
    // Spec 0038, AC-3: shop job money has its own key
    if (dto.outsourcedCost != null) {
      assertTicketAction(ability, ticket, 'outsourceCosts');
    }

    if (ticket.updatedAt.toISOString() !== dto.lastUpdatedAt) {
      throw new ConflictException(STALE_TICKET);
    }

    // Cost encoding is available from IN_PROGRESS through verification, or once finished. Spec
    // 0038, AC-6b: also at an outside shop, so in house work before the send can be recorded
    if (
      !COST_SAVE_STATUSES.includes(ticket.repairStatus) &&
      !isFinished(ticket.repairStatus)
    ) {
      throw new BadRequestException(COSTS_STATUS_REFUSAL);
    }

    if (isFinished(ticket.repairStatus) && !ticket.isUnlocked) {
      throw new BadRequestException(
        'This ticket is locked. You must unlock the ticket first to edit costs.',
      );
    }

    const shopCost =
      dto.outsourcedCost == null
        ? null
        : await this.shopCostCorrection(
            ticket,
            dto.outsourcedCost,
            user,
            ability,
          );

    let partsCost: number;
    const laborCost = dto.laborCost ?? Number(ticket.laborCost ?? 0);

    if (!dto.isLumpSum && (!dto.parts || dto.parts.length === 0)) {
      throw new BadRequestException(
        'At least one part is required in itemized mode',
      );
    }

    let partsData: {
      repairTicketId: string;
      description: string;
      unitCost: number;
      quantity: number;
      subtotal: number;
      knowledgeEntryPartId: string | null;
      partId: string | null;
    }[] = [];

    if (dto.isLumpSum) {
      partsCost = dto.partsCost ?? Number(ticket.partsCost ?? 0);
    } else {
      // Spec 0051, AC-11: each line's Parts list link; a value retired since stays on its ticket
      const links = await resolvePartLinks(
        this.prisma,
        dto.parts!.map((p) => ({ partId: p.partId, text: p.description })),
        new Set(
          ticket.repairParts.flatMap((p) => (p.partId ? [p.partId] : [])),
        ),
      );
      partsData = dto.parts!.map((p, i) => ({
        repairTicketId: id,
        description: links[i].text,
        unitCost: p.unitCost,
        quantity: p.quantity,
        subtotal: p.unitCost * p.quantity,
        knowledgeEntryPartId: p.knowledgeEntryPartId ?? null,
        partId: links[i].partId,
      }));
      await this.assertFixParts(
        id,
        partsData.flatMap((p) =>
          p.knowledgeEntryPartId ? [p.knowledgeEntryPartId] : [],
        ),
      );
      partsCost = partsData.reduce((sum, p) => sum + Number(p.subtotal), 0);
    }

    // Spec 0038, AC-6 and 0003 AC-39: the shop cost stays as it is unless it is being corrected
    const outsourcedCost =
      dto.outsourcedCost ?? storedCosts(ticket).outsourcedCost;
    const totalCost = ticketTotal(partsCost, laborCost, outsourcedCost);
    // One COST_UPDATE row for the whole save, with every field that changed (spec 0010, AC-6),
    // then LOCKED when the save relocks an unlocked ticket (spec 0021, AC-1, AC-3, AC-3b)
    const note = ticket.isUnlocked ? ticket.unlockReason : null;
    const events = [
      costEvent(
        storedCosts(ticket),
        {
          partsCost,
          laborCost,
          outsourcedCost,
          totalCost,
          isLumpSum: dto.isLumpSum,
        },
        note,
      ),
      ...(ticket.isUnlocked ? [lockedEvent()] : []),
    ].filter((e) => e.changes.length > 0);
    const now = new Date();
    const rows = events.map((event, i) => ({
      repairTicketId: id,
      ...auditData(user, event, stampedAt(now, i)),
    }));

    const updated = await this.prisma.$transaction(async (tx) => {
      // The stale check again, first: only the loaded updatedAt may move on (spec 0014, AC-12)
      const { count } = await tx.repairTicket.updateMany({
        where: { id, updatedAt: ticket.updatedAt },
        data: {
          isLumpSum: dto.isLumpSum,
          partsCost,
          laborCost,
          ...(shopCost && { outsourcedCost }),
          totalCost,
          isUnlocked: false,
          updatedAt: now,
          // A save that writes no audit row is not activity (spec 0010, AC-10); else the newest row's time
          ...(rows.length > 0 && {
            lastActivityAt: rows[rows.length - 1].createdAt,
          }),
        },
      });
      if (count === 0) throw new ConflictException(STALE_TICKET);

      // The job keeps its own final cost: the shop reports, and any later close, add these up
      if (shopCost) {
        const corrected = await tx.outsourcedJob.updateMany({
          where: { id: shopCost.jobId, state: 'CLOSED' },
          data: { finalCost: shopCost.finalCost },
        });
        if (corrected.count === 0) throw new ConflictException(STALE_TICKET);
      }

      // Clear existing itemized parts, then re-create them if itemized
      await tx.repairPart.deleteMany({ where: { repairTicketId: id } });
      if (!dto.isLumpSum && partsData.length > 0) {
        await tx.repairPart.createMany({ data: partsData });
      }

      for (const data of rows) await tx.auditLog.create({ data });
      return tx.repairTicket.findUniqueOrThrow({
        where: { id },
        include: ticketInclude,
      });
    });

    this.logger.log(
      `Costs updated on ticket ${ticket.repairNumber} by ${user.email}`,
    );
    return this.present(updated, ability);
  }

  /**
   * Spec 0038, 0003 AC-39: the correction of what the outside shops charged, as the final cost of
   * the ticket's newest closed shop job; null when the amount is the stored one. `outsourcedCost`
   * is the sum of the closed jobs, so earlier rounds keep theirs. A raise that a close would need
   * approval for (0004 AC-41) needs an approver who isn't the job's closer (0004 AC-43).
   */
  private async shopCostCorrection(
    ticket: RepairTicket,
    outsourcedCost: number,
    user: JwtUser,
    ability: AppAbility,
  ): Promise<{ jobId: string; finalCost: number } | null> {
    const closed = await this.prisma.outsourcedJob.findMany({
      where: { repairTicketId: ticket.id, state: 'CLOSED' },
      orderBy: { sequence: 'desc' },
    });
    if (!shopCostCorrectable(ticket, closed)) throw shopCostLocked();
    if (outsourcedCost === storedCosts(ticket).outsourcedCost) return null;

    const [job, ...earlier] = closed;
    const others = earlier.reduce(
      (sum, j) => sum + Number(j.finalCost ?? 0),
      0,
    );
    const finalCost = Math.round((outsourcedCost - others) * 100) / 100;
    if (finalCost <= 0) {
      throw badOutsource(
        `Earlier shop jobs on this ticket cost PHP ${others.toFixed(2)}, so the outside shop cost must be more than that.`,
      );
    }
    const raised = finalCost > Number(job.finalCost ?? 0);
    const rule = approvalRuleFor(
      finalCost,
      job.authorizedAmount == null ? null : Number(job.authorizedAmount),
      this.outsourceApprovalPolicy(),
    );
    if (raised && rule) {
      if (!ability.can('outsourceApprove', subject('RepairTicket', ticket))) {
        throw correctionNeedsApprover();
      }
      if (job.closedByUserId === user.sub) throw correctionSelfApproval();
    }
    return { jobId: job.id, finalCost };
  }

  // ── Unlock terminal ticket ────────────────────────────────────────────────

  // ticket.unlock is checked by the route's guard
  async unlockTicket(
    id: string,
    dto: UnlockTicketDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    const ticket = await this.prisma.repairTicket.findUnique({ where: { id } });
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    // Spec 0046, AC-3: the key alone is not enough; the ticket must be in the caller's garages
    assertTicketAction(ability, ticket, 'unlock');

    if (ticket.updatedAt.toISOString() !== dto.lastUpdatedAt) {
      throw new ConflictException(STALE_TICKET);
    }

    if (!isFinished(ticket.repairStatus)) {
      throw new BadRequestException(
        'Only Closed or Cancelled tickets can be unlocked',
      );
    }

    if (ticket.isUnlocked) {
      throw new BadRequestException('This ticket is already unlocked');
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      // The stale check again inside the transaction (spec 0014, AC-12)
      const { count } = await tx.repairTicket.updateMany({
        where: { id, updatedAt: ticket.updatedAt },
        data: {
          isUnlocked: true,
          unlockReason: dto.unlockReason.trim(),
          lastActivityAt: now,
          updatedAt: now,
        },
      });
      if (count === 0) throw new ConflictException(STALE_TICKET);
      await tx.auditLog.create({
        data: {
          repairTicketId: id,
          ...auditData(user, unlockEvent(dto.unlockReason), now),
        },
      });
      return tx.repairTicket.findUniqueOrThrow({
        where: { id },
        include: ticketInclude,
      });
    });

    this.logger.log(
      `Ticket ${ticket.repairNumber} unlocked by ${user.email}: ${dto.unlockReason}`,
    );
    return this.present(updated, ability);
  }

  // ── Audit timeline (keyset paged, newest first) ──────────────────────────

  /** One ticket's events, read by the ticket timeline (spec 0036). */
  async findAuditEvents(
    query: {
      ticketId: string;
      categories?: AuditCategory[];
      cursor?: string;
      limit?: number;
    },
    ability: AppAbility,
  ): Promise<{ data: AuditEvent[]; nextCursor: string | null }> {
    const limit = query.limit ?? AUDIT_PAGE_SIZE;

    const filters: Prisma.AuditLogWhereInput[] = [];
    const kind = auditKindFilter(query.categories);
    if (kind) filters.push(kind);
    filters.push({ repairTicketId: query.ticketId });
    if (query.cursor) filters.push(olderThan(decodeCursor(query.cursor)));
    // Spec 0017, AC-16 and spec 0021, AC-12: document and cost events stay hidden without ticket.costs.view
    const hidden = hiddenAuditEvents(canViewCosts(ability));
    if (hidden) filters.push(hidden);
    // Spec 0046, Coverage: a limited holder sees rows about tickets they may read, never rows
    // about no ticket
    if (garagesOf(ability) !== null) {
      const readable = readableTickets(ability);
      if (!readable) return { data: [], nextCursor: null };
      filters.push({ repairTicket: { is: readable } });
    }

    // One extra row tells us whether anything older remains
    const rows = await this.prisma.auditLog.findMany({
      where: { AND: filters },
      select: {
        id: true,
        action: true,
        actorUserId: true,
        actorName: true,
        actorEmail: true,
        actorRole: true,
        changes: true,
        note: true,
        createdAt: true,
        repairTicket: { select: { id: true, repairNumber: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const page = rows.slice(0, limit);

    return {
      data: page.map(toAuditEvent),
      nextCursor:
        rows.length > limit ? encodeCursor(page[page.length - 1]) : null,
    };
  }

  // ── Private helpers ──────────────────────────────────────────────────────

  /**
   * formatTicket plus each linked entry's typical hours, for one ticket (spec 0007, AC-27). The
   * edit endpoints (spec 0019) answer with it too, so every write returns the same shape.
   */
  async present(ticket: TicketRow, ability: AppAbility) {
    const issues = ticket.issues;
    const entryIds = [
      ...new Set(
        issues.flatMap((i) => (i.knowledgeEntryId ? [i.knowledgeEntryId] : [])),
      ),
    ];
    const [
      stats,
      lastRejection,
      photoCounts,
      expediteRequests,
      override,
      vehicleOpenTicket,
      outsourceJobs,
      knowledgeHints,
      timeEntries,
    ] = await Promise.all([
      loadStats(
        this.prisma,
        entryIds,
        this.settings.get('knowledge.min_samples'),
        this.settings.get('timelog.entered_gap_flag_percent'),
      ),
      this.lastRejection(ticket),
      livePhotoCounts(this.prisma, ticket.id),
      // Spec 0029 (child 0003), AC-18: the banner's waiting BMS requests
      waitingExpedites(this.prisma, ticket.id),
      // Spec 0033, AC-5 and AC-9: the ticket's newest override
      this.prisma.auditLog
        .findMany({
          where: { repairTicketId: ticket.id, action: 'STATUS_OVERRIDE' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: overrideRowSelect,
          take: 1,
        })
        .then((rows) => rows[0] ?? null),
      // Spec 0033, AC-12: the dialog's advance warning, only where a reopen is possible
      isFinished(ticket.repairStatus) &&
      ability.can('overrideStatus', subject('RepairTicket', ticket))
        ? findOpenTicket(this.prisma, ticket.vehicleId, ticket.id)
        : null,
      // Spec 0038, 0002 AC-22: the open shop job for the panel, and how many rounds there were
      this.prisma.outsourcedJob.findMany({
        where: { repairTicketId: ticket.id },
        orderBy: { sequence: 'desc' },
      }),
      // Spec 0035, AC-37: only for who may suggest, while the module is on
      this.settings.isModuleOn('knowledge') &&
      ability.can('create', 'KnowledgeSuggestion')
        ? loadKnowledgeHints(
            this.prisma,
            issues,
            this.settings.get('knowledge.group_min_size'),
          )
        : null,
      // Spec 0039: everyone's entries, removed ones included (listed, never counted)
      this.prisma.timeEntry.findMany({
        where: { repairTicketId: ticket.id },
        orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
        include: entryInclude,
      }),
    ]);
    const openJob = outsourceJobs.find((j) =>
      OPEN_JOB_STATES.includes(j.state),
    );
    const jobOrder = openJob
      ? await this.prisma.attachment.findFirst({
          where: {
            outsourcedJobId: openJob.id,
            kind: 'JOB_ORDER',
            deletedAt: null,
          },
          select: { id: true },
        })
      : null;
    const hours = new Map(
      entryIds.map((id) => [id, stats.get(id)?.typicalHours ?? null]),
    );
    const base = this.formatTicket(ticket, ability, hours);
    // Spec 0044: versions, headline, the Unsafe strip and the part lines of each linked fix
    const fromFix = await loadTicketKnowledge(this.prisma, {
      issues,
      addedLineIds: new Set(
        (ticket.repairParts ?? []).flatMap((p) =>
          p.knowledgeEntryPartId ? [p.knowledgeEntryPartId] : [],
        ),
      ),
      // Spec 0039, AC-31: part prices are money, so they also need ticket.costs.view
      costs: seesPartCosts(ability) && canViewCosts(ability),
      minSamples: this.settings.get('knowledge.min_samples'),
    });
    return {
      ...base,
      can: {
        ...base.can,
        // Spec 0038, 0003 AC-39: the shop cost field of the costs form, with both money keys
        editShopCost:
          base.can.editCosts &&
          ability.can('outsourceCosts', subject('RepairTicket', ticket)) &&
          shopCostCorrectable(ticket, outsourceJobs),
      },
      issues: base.issues.map((issue) => ({
        ...issue,
        knowledgeHint: knowledgeHints?.get(issue.id) ?? null,
        ...(fromFix.get(issue.id) ?? {}),
      })),
      // Single ticket responses only; list rows carry neither (spec 0014, AC-13, AC-14)
      moves: this.movesOut(ticket, ability, photoCounts),
      lastRejection,
      // Spec 0018: whether work has started decides the photo strip's group order (AC-16)
      workStartedAt: ticket.workStartedAt?.toISOString() ?? null,
      expediteRequests,
      // Spec 0033, AC-10: a reopen tells VMMS only when the truck is linked to it (AC-6)
      truckInVmms: ticket.vehicle.vmmsVehicleId !== null,
      ...overrideView(ticket, override),
      // Spec 0033, AC-12: for every ticket, unlike truckRemoved (open tickets only)
      truckInFleet:
        ticket.vehicle.isActive && ticket.vehicle.deletedAt === null,
      vehicleOpenTicket,
      // Spec 0049: the open hold in full, an ended hold still to decide, and parts to add
      ...(await this.holdFields(ticket, ability)),
      // Spec 0034, AC-1 and AC-4: the banner's waiting request and the Request transfer button
      transferRequest: transferView(ticket, ability),
      canRequestTransfer: canRequestTransfer(ticket, ability),
      outsourceJob: openJob
        ? presentJob(
            openJob,
            ticket.repairNumber,
            ability,
            jobOrder?.id ?? null,
            this.outsourceApprovalPolicy(),
            openJob.state === 'AWAITING_APPROVAL'
              ? await this.notifications.holderCount(
                  this.prisma,
                  'ticket.outsource.approve',
                  openJob.closedByUserId,
                  ticket.garageId,
                )
              : null,
          )
        : null,
      outsourceJobCount: outsourceJobs.length,
      // Spec 0039, AC-31: the Time block; can.clock is the start check of AC-4
      timeLog: buildTimeLog({
        suggestedHours: suggestedHours(
          timeEntries,
          issues.map((i) => ({ id: i.id, steps: i.steps ?? [] })),
          new Date(),
        ),
        entries: timeEntries,
        assigned: ticket.assignments.map((a) => ({
          mechanicId: a.mechanicId,
          name: a.mechanic.name,
          authUserId: a.mechanic.authUserId,
        })),
        userId: abilityUserId(ability),
        canClock:
          ticket.repairStatus === RepairStatus.IN_PROGRESS &&
          ability.can('work', subject('RepairTicket', ticket)),
        canManage: ability.can('manageTime', subject('RepairTicket', ticket)),
        rules: {
          shiftStartMinutes: this.settings.get('timelog.shift_start'),
          shiftEndMinutes: this.settings.get('timelog.shift_end'),
          backdateMaxMinutes: this.settings.get('timelog.backdate_max_minutes'),
        },
        now: new Date(),
      }),
      // Spec 0039, AC-25: the Things to look at list, the same for the web and the phone
      verifyChecks: computeVerifyChecks(issues, photoCounts.after, {
        usualHours: hours,
        usualPercent: this.settings.get('timelog.usual_time_flag_percent'),
        gapPercent: this.settings.get('timelog.entered_gap_flag_percent'),
      }),
    };
  }

  /** AC-14: the Send back still in force, shown only while the ticket is In progress or On hold. */
  private async lastRejection(ticket: TicketRow) {
    if (
      ticket.repairStatus !== RepairStatus.IN_PROGRESS &&
      ticket.repairStatus !== RepairStatus.ON_HOLD
    ) {
      return null;
    }
    const rows = await this.prisma.auditLog.findMany({
      // Spec 0033, AC-8: an override ends a send back, so the scan reads both actions
      where: {
        repairTicketId: ticket.id,
        action: { in: ['STATUS_CHANGE', 'STATUS_OVERRIDE'] },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        action: true,
        changes: true,
        note: true,
        actorName: true,
        actorEmail: true,
        createdAt: true,
      },
      // The scan stops at the newest send or send back; hold moves in between are the only
      // rows it skips, so a short window is enough
      take: REJECTION_SCAN_ROWS,
    });
    return lastRejectionFrom(rows);
  }

  /** The moves the web app offers: the status endpoint moves this caller may make now (AC-13). */
  private movesOut(
    ticket: TicketRow,
    ability: AppAbility,
    photoCounts: PhotoCounts,
  ) {
    const knowledgeOn = this.settings.isModuleOn('knowledge');
    const switches = this.photoSwitches();
    return movesFor(ticket, ability).map((m) => {
      const need = m.needs?.[0] ?? null;
      // Spec 0015, AC-5: the close needs costs while the setting is on and none are recorded
      const costsNeeded =
        m.to === RepairStatus.CLOSED &&
        this.settings.get('tickets.require_costs_to_close') &&
        !hasCosts(ticket);
      return {
        to: m.to,
        label: m.label!,
        kind: m.kind,
        needs: costsNeeded
          ? 'costs'
          : need === 'resolutions' && !knowledgeOn
            ? null
            : need,
        // Spec 0018: a photo can't be added inside the move dialog, so it is not a need; the
        // same check as the server's (AC-4 to AC-6)
        blockedBy: photoNeedUnmet(m, switches, photoCounts),
      };
    });
  }

  /** Spec 0018, AC-4 to AC-6: the three photo switches, read per request. */
  private photoSwitches(): PhotoSwitches {
    return {
      requireBeforeToStart: this.settings.get(
        'tickets.require_before_photo_to_start',
      ),
      requireAfterToSend: this.settings.get(
        'tickets.require_after_photo_to_send',
      ),
      requireAfterToClose: this.settings.get(
        'tickets.require_after_photo_to_close',
      ),
    };
  }

  /**
   * Spec 0049 (the API section): `hold`, the open hold with what the caller may do; `holdToDecide`,
   * the newest ended hold nobody decided, for approvers (AC-17); `holdPartsToAdd`, the lines of
   * resumed, outsourced or overridden holds not yet added, while the caller may edit costs (AC-18).
   */
  private async holdFields(ticket: TicketRow, ability: AppAbility) {
    const now = new Date();
    const userId = abilityUserId(ability);
    const approver = ability.can(
      'approveHold',
      subject('RepairTicket', ticket),
    );
    const [ended, partsToAdd] = await Promise.all([
      approver
        ? this.prisma.ticketHold.findFirst({
            where: {
              repairTicketId: ticket.id,
              endedAt: { not: null },
              decision: HoldDecision.PENDING,
            },
            orderBy: { startedAt: 'desc' },
            select: {
              id: true,
              reasonName: true,
              startedAt: true,
              endedAt: true,
              requestedByName: true,
              requestedByUserId: true,
              decision: true,
            },
          })
        : null,
      costsEditable(ticket) &&
      ability.can('editCosts', subject('RepairTicket', ticket))
        ? this.prisma.ticketHoldPart.count({
            where: partsToAddWhere(ticket.id),
          })
        : 0,
    ]);
    return {
      hold: detailHoldView(ticket, userId, ability, now),
      holdToDecide:
        ended && mayDecide(ticket, ended, ability)
          ? {
              id: ended.id,
              reasonName: ended.reasonName,
              startedAt: ended.startedAt.toISOString(),
              endedAt: ended.endedAt?.toISOString() ?? null,
              requestedByName: ended.requestedByName,
            }
          : null,
      holdPartsToAdd: partsToAdd,
    };
  }

  private formatTicket(
    ticket: TicketRow,
    ability: AppAbility,
    typicalHours: Map<string, number | null> = new Map(),
  ) {
    const costs = visibleCostFields(ability);
    // != null so a stored 0 is sent as 0 (recorded); a field the caller may not read is null (AC-11)
    const cost = (field: CostField) => {
      const value = ticket[field];
      return costs.has(field) && value != null ? Number(value) : null;
    };
    const target = subject('RepairTicket', ticket);
    const open = OPEN_STATUSES.includes(ticket.repairStatus);
    const working =
      ticket.repairStatus === RepairStatus.IN_PROGRESS ||
      ticket.repairStatus === RepairStatus.ON_HOLD;
    const base = {
      id: ticket.id,
      repairNumber: ticket.repairNumber,
      status: ticket.repairStatus,
      // Spec 0029, AC-16: the ticket page asks for the truck's upcoming trips by it
      vehicleId: ticket.vehicleId,
      vehiclePlate: ticket.vehicle.plateNumber,
      vehicleModel: ticket.vehicle.model,
      // Spec 0029, AC-12: both null on a ticket opened from a VMMS referral
      driverName: ticket.driver?.name ?? null,
      fromVmmsWorkOrder: ticket.referrals?.[0]?.workOrderNumber ?? null,
      fromVmmsSource: ticket.referrals?.[0]?.source ?? null,
      retirement: ticket.retirementRequest
        ? {
            ...ticket.retirementRequest,
            // Money: null without ticket.costs.view (spec 0039, AC-31)
            estimatedRepairCost:
              !costs.has('totalCost') ||
              ticket.retirementRequest.estimatedRepairCost === null
                ? null
                : Number(ticket.retirementRequest.estimatedRepairCost),
            decidedAt:
              ticket.retirementRequest.decidedAt?.toISOString() ?? null,
          }
        : null,
      previousTicket: ticket.previousTicket ?? null,
      followUpTicket: ticket.followUpTickets?.[0] ?? null,
      // Spec 0029, AC-35: worked out on read, never stored. An open ticket whose truck VMMS
      // removed; the Admin cancels it, or VMMS reactivates the truck and the sync clears it
      truckRemoved: open && !ticket.vehicle.isActive,
      // Spec 0029, AC-36 and spec 0038: the outside shop the ticket went to, set by a send
      outsideShopName: ticket.outsideShopName,
      // Spec 0019, AC-4: so the details edit can tell a swap from the same driver
      driverId: ticket.driverId,
      garageLocation: ticket.garage.name,
      // Spec 0046, AC-15: the id lets the assign picker put the ticket's garage first
      garage: { id: ticket.garage.id, name: ticket.garage.name },
      odometerReading: ticket.odometer,
      // Spec 0029 (child 0005), AC-28, AC-29 and AC-31
      closingOdometer: ticket.closingOdometer,
      closeOutcome: ticket.closeOutcome,
      isRepeatRepair: ticket.isRepeatRepair,
      priority: ticket.priority,
      dueAt: ticket.dueAt?.toISOString() ?? null,
      dueAtSource: ticket.dueAtSource,
      // Spec 0030, AC-11: the browser can't read settings, so it compares this with its fetch time
      dueSoonAt:
        dueSoonAt(
          ticket,
          this.settings.get('tickets.due_soon_hours'),
        )?.toISOString() ?? null,
      reportedByName: ticket.reportedByName,
      // Spec 0016, AC-4: null on tickets made before they were stored
      accountType: ticket.accountType,
      corporation: ticket.corporation,
      verifiedByName: ticket.verifiedByName,
      verifiedAt: ticket.verifiedAt?.toISOString() ?? null,
      // Spec 0019, AC-19: the last edit after create; null until someone edits
      editedAt: ticket.editedAt?.toISOString() ?? null,
      editedByName: ticket.editedByName,
      issueDescription:
        ticket.issues && ticket.issues.length > 0
          ? ticket.issues.map((i) => i.description).join(', ')
          : '',
      createdAt: ticket.createdAt.toISOString(),
      updatedAt: ticket.updatedAt.toISOString(),
      lastActivityAt: ticket.lastActivityAt.toISOString(),
      statusChangedAt: ticket.statusChangedAt.toISOString(),
      closedAt: ticket.closedAt?.toISOString() ?? null,
      cancellationReason: ticket.cancellationReason,
      isUnlocked: ticket.isUnlocked,
      remarks: ticket.remarks,
      issues: ticket.issues.map((i) =>
        formatIssue(i, typicalHours, (earlier) =>
          ability.can(
            'read',
            subject('RepairTicket', earlier as unknown as RepairTicket),
          ),
        ),
      ),
      // Built from TicketAssignment, so callers see the same list as before (AC-5)
      mechanics: ticket.assignments.map((a) => ({
        id: a.mechanic.id,
        name: a.mechanic.name,
        homeGarage: a.mechanic.garage ?? null,
      })),
      // Spec 0019, AC-13: the dashboard's "No mechanic" item reads it from list rows
      mechanicCount: ticket.assignments.length,
      partsCost: cost('partsCost'),
      laborCost: cost('laborCost'),
      totalCost: cost('totalCost'),
      // Spec 0011, AC-34: worked out from the loaded assignments, so a list costs no extra query
      hasInactiveMechanic:
        open && ticket.assignments.some((a) => !a.mechanic.isActive),
      needsMechanic:
        working && !ticket.assignments.some((a) => a.mechanic.isActive),
      // Spec 0034, AC-4: the "Transfer requested" marker on list and dashboard rows
      transferPending: ticket.transferRequests.length > 0,
      // Spec 0049, AC-20: the open hold's short form; the single ticket answer replaces it
      hold: listHoldView(ticket, new Date()),
      // Spec 0038, 0004 AC-47: Pending approval rows only
      outsourceClosedByUserId:
        ticket.repairStatus === RepairStatus.PENDING_APPROVAL
          ? (ticket.outsourcedJobs[0]?.closedByUserId ?? null)
          : null,
      // The open shop job's authorized amount (the quote); money, so null without
      // ticket.costs.view, and null with no open job or no amount yet
      outsideQuote:
        costs.has('totalCost') &&
        ticket.outsourcedJobs?.[0]?.authorizedAmount != null
          ? Number(ticket.outsourcedJobs[0].authorizedAmount)
          : null,
      // What the caller may do on this ticket, so the web app never guesses (spec 0011, AC-12a)
      can: {
        work: ability.can('work', target),
        administer: ability.can('administer', target),
        // Spec 0014, AC-13: false on a ticket the caller is assigned to
        verify: ability.can('verify', target),
        // Spec 0035 child 0002: the per issue Good and Not fixed marks
        reviewIssues:
          ticket.repairStatus === RepairStatus.FOR_VERIFICATION &&
          ability.can('verify', target),
        editCosts: ability.can('editCosts', target),
        unlock: ability.can('unlock', target),
        assign: ability.can('assign', target),
        // Spec 0019, AC-1: the details and issue Edit controls
        edit: ability.can('edit', target),
        // Spec 0023, AC-2: the Edit steps and Add steps controls
        editChecklist: ability.can('editChecklist', target),
        // Spec 0030, AC-8 and AC-14: the Change control on the Due row, open tickets only
        // Spec 0049, AC-12: never while held (the routes answer 409 TICKET_ON_HOLD)
        editDueDate:
          open &&
          ticket.repairStatus !== RepairStatus.ON_HOLD &&
          ability.can('editDueDate', target),
        // Spec 0038, 0002 AC-15 and AC-29: Send to outside shop and Bring back in house
        outsource:
          SENDABLE_STATUSES.includes(ticket.repairStatus) &&
          ability.can('outsource', target),
        bringBack:
          ticket.repairStatus === RepairStatus.OUTSOURCED &&
          ability.can('outsource', target),
      },
    };

    // The rest of the cost record follows the same key, as before the matrix (AC-14).
    // A ticket's history is read from GET /vrms/repairs/:id/timeline
    if (costs.has('totalCost')) {
      return {
        ...base,
        isLumpSum: ticket.isLumpSum,
        // Spec 0038, AC-6: the part of the total the outside shops charged
        outsourcedCost: storedCosts(ticket).outsourcedCost,
        unlockReason: ticket.unlockReason,
        driverIsVerified: ticket.driver?.isVerified,
        repairParts: ticket.repairParts.map((p) => ({
          id: p.id,
          description: p.description,
          unitCost: Number(p.unitCost),
          quantity: p.quantity,
          subtotal: Number(p.subtotal),
          // Spec 0044 AC-24: the fix part line it came from, kept when costs are edited
          knowledgeEntryPartId: p.knowledgeEntryPartId,
          // Spec 0051, AC-12: the Parts list value, sent back on save like the fix part line
          partId: p.partId,
        })),
      };
    }

    return base;
  }
}

/** Spec 0033: the audit row fields the override line and "Closed by override" read. */
const overrideRowSelect = {
  changes: true,
  note: true,
  actorName: true,
  actorEmail: true,
  createdAt: true,
} satisfies Prisma.AuditLogSelect;

type OverrideRow = Prisma.AuditLogGetPayload<{
  select: typeof overrideRowSelect;
}>;

/** The status an override row moved the ticket into. */
function overrideAfter(row: Pick<OverrideRow, 'changes'>): string | null {
  return (
    readChanges(row.changes).find((c) => c.field === 'repairStatus')?.after ??
    null
  );
}

/**
 * Spec 0033, AC-5 and AC-9, Value sourcing: the override line shows only while the newest override
 * is the ticket's latest status move (its row time equals statusChangedAt, since the override
 * stamps both with one clock reading). "Closed by override" needs a closed ticket with no verifier
 * whose newest override moved it into Closed.
 */
export function overrideView(
  ticket: Pick<
    RepairTicket,
    'repairStatus' | 'statusChangedAt' | 'verifiedByUserId'
  >,
  row: OverrideRow | null,
) {
  const byName = row ? (row.actorName ?? row.actorEmail ?? '') : '';
  const latest =
    row && row.createdAt.getTime() === ticket.statusChangedAt.getTime();
  const closedByOverride =
    !!row &&
    ticket.repairStatus === RepairStatus.CLOSED &&
    !ticket.verifiedByUserId &&
    overrideAfter(row) === RepairStatus.CLOSED;
  return {
    override:
      row && latest
        ? {
            byName,
            at: row.createdAt.toISOString(),
            reason: row.note ?? '',
            from:
              readChanges(row.changes).find((c) => c.field === 'repairStatus')
                ?.before ?? null,
          }
        : null,
    closedByOverride,
    closedByOverrideName: closedByOverride ? byName : null,
  };
}

/** Spec 0029, AC-36: the statuses where the truck is at an outside shop. */
export function atOutsideShop(status: RepairStatus): boolean {
  return (
    status === RepairStatus.OUTSOURCED ||
    status === RepairStatus.PENDING_APPROVAL
  );
}

/** Spec 0029, AC-8: someone already opened, added or rejected this referral. */
export const referralAlreadyDecided = () =>
  new ConflictException({
    statusCode: 409,
    code: 'REFERRAL_ALREADY_DECIDED',
    message: 'This referral was already handled.',
  });
