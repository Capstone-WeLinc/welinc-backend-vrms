import { Injectable, NotFoundException } from '@nestjs/common';
import type {
  Prisma,
  Referral,
  ReferralPhotoState,
  ReferralSource,
  ReferralStatus,
} from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';
import { decodeCursor, encodeCursor } from '../../vrms/audit-events';
import { OPEN_STATUSES } from '../../vrms/ticket-statuses';
import { AttachmentsService } from '../../attachments/attachments.service';
import type {
  ReferralDetails,
  StoredFinding,
  StoredMeasurement,
} from './referral-intake';
import { ReferralPhotoWorker } from './referral-photos.worker';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { inCallerGarages, pickedGarageFilter } from '../../vrms/ticket-access';

// Spec 0029 (child 0002), AC-7: the Referrals tab's reads, for holders of integration.respond.
// Spec 0046, Coverage: a limited holder sees the referrals of trucks in their garages.

export type ReferralListQuery = {
  /** Any of these; WAITING when left out. */
  status?: ReferralStatus[];
  cursor?: string;
  limit?: number;
  /** Spec 0046, AC-12: the top bar's picked garage. */
  garageId?: string;
};

/** How many referrals each tab of the Referrals page holds. */
export type ReferralCounts = {
  waiting: number;
  accepted: number;
  declined: number;
};

/** The tab each status is on: an accepted referral opened a ticket or joined an open one. */
const COUNTED_AS: Record<ReferralStatus, keyof ReferralCounts> = {
  WAITING: 'waiting',
  OPENED_TICKET: 'accepted',
  ADDED_TO_TICKET: 'accepted',
  REJECTED: 'declined',
};

/** A finding as one line: its label, plus the note when it has one. Null with no finding. */
export function findingText(finding: StoredFinding | undefined): string | null {
  if (!finding) return null;
  return finding.note ? `${finding.label}: ${finding.note}` : finding.label;
}

// Spec 0052, AC-14: what a referral shows of VMMS's inspection

const photosForView = {
  orderBy: { position: 'asc' },
  include: { attachment: { select: { deletedAt: true } } },
} satisfies Prisma.ReferralPhotoFindManyArgs;
type PhotoRow = Prisma.ReferralPhotoGetPayload<typeof photosForView>;

export type FindingView = {
  checklistItemId: string;
  label: string;
  note: string | null;
  mechanicNote: string | null;
  expectedResult: string | null;
  measurement: (StoredMeasurement & { outOfRange: boolean }) | null;
  partsUsed: string | null;
  quantity: string | null;
};

export type ReferralPhotoView = {
  id: string;
  checklistItemId: string;
  fileName: string;
  state: ReferralPhotoState;
  /** Why it was not copied, in words. */
  reason: string | null;
  /** An Admin removed it on the ticket (AC-30). */
  removed: boolean;
  url: string | null;
  thumbnailUrl: string | null;
};

export type InspectionView = {
  id: string;
  receivedAt: string;
  workOrderNumber: string | null;
  source: ReferralSource;
  fuelTransactionId: string | null;
  odometerReading: number;
  findings: FindingView[];
  chiefMechanicRemarks: string | null;
  details:
    (ReferralDetails & { garage: { id: string; name: string } | null }) | null;
  photos: ReferralPhotoView[];
  photosCut: { kept: number; sent: number } | null;
};

/** Below the lowest or above the highest allowed value; a limit VMMS didn't send never counts. */
export function outOfRange(m: StoredMeasurement): boolean {
  return (
    (m.min !== null && m.value < m.min) || (m.max !== null && m.value > m.max)
  );
}

/** A finding with every key, older rows included. */
function findingView(f: StoredFinding): FindingView {
  return {
    checklistItemId: f.checklistItemId,
    label: f.label,
    note: f.note,
    mechanicNote: f.mechanicNote ?? null,
    expectedResult: f.expectedResult ?? null,
    measurement: f.measurement
      ? { ...f.measurement, outOfRange: outOfRange(f.measurement) }
      : null,
    partsUsed: f.partsUsed ?? null,
    quantity: f.quantity ?? null,
  };
}

const referralNotFound = () =>
  new NotFoundException({
    statusCode: 404,
    code: 'REFERRAL_NOT_FOUND',
    message: 'This referral was not found.',
  });

/**
 * The referrals the caller may see: trucks in their garages, narrowed by the top bar's pick. The
 * list and the `referrals` nav count both read it, so the count always equals the list.
 */
export function referralScope(
  ability: AppAbility,
  picked: string | undefined,
): Prisma.ReferralWhereInput {
  const garageId = pickedGarageFilter(ability, picked);
  return garageId ? { vehicle: { garageId } } : {};
}

@Injectable()
export class ReferralsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly attachments: AttachmentsService,
    private readonly copier: ReferralPhotoWorker,
  ) {}

  /**
   * Newest first; `status` defaults to WAITING. `counts` is for the tab labels, whatever the
   * filter; `waitingCount` is `counts.waiting`, kept for clients from before `counts`.
   */
  async list(query: ReferralListQuery, ability: AppAbility) {
    const status = query.status ?? ['WAITING'];
    // Spec 0046, AC-12: the top bar's picked garage narrows it
    const mine = referralScope(ability, query.garageId);
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const after = query.cursor ? decodeCursor(query.cursor) : null;
    const where: Prisma.ReferralWhereInput = {
      ...mine,
      status: { in: status },
      ...(after
        ? {
            OR: [
              { receivedAt: { lt: after.createdAt } },
              { receivedAt: after.createdAt, id: { lt: after.id } },
            ],
          }
        : {}),
    };
    const [rows, counts] = await Promise.all([
      this.prisma.referral.findMany({
        where,
        orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: {
          id: true,
          receivedAt: true,
          vehiclePlate: true,
          workOrderNumber: true,
          source: true,
          findings: true,
          status: true,
          repairTicket: { select: { id: true, repairNumber: true } },
          // Spec 0052, AC-14: the copied ones
          _count: { select: { photos: { where: { state: 'COPIED' } } } },
          vehicle: {
            select: {
              make: true,
              model: true,
              garage: { select: { id: true, name: true } },
            },
          },
        },
      }),
      this.counts(mine),
    ]);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        receivedAt: r.receivedAt.toISOString(),
        vehiclePlate: r.vehiclePlate,
        workOrderNumber: r.workOrderNumber,
        // Child 0005, AC-30: the chip reads "From VMMS fuel anomaly"
        source: r.source,
        findingsCount: (r.findings as StoredFinding[]).length,
        photoCount: r._count.photos,
        // The triage row: what the truck is, where it is, and the first thing VMMS found
        firstFinding: findingText((r.findings as StoredFinding[])[0]),
        // VMMS sends no severity on a finding yet, so there is nothing to rank
        topSeverity: null,
        vehicle: { make: r.vehicle.make, model: r.vehicle.model },
        garage: r.vehicle.garage,
        status: r.status,
        repairTicket: r.repairTicket,
      })),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ createdAt: last.receivedAt, id: last.id })
          : null,
      waitingCount: counts.waiting,
      counts,
    };
  }

  /** The three tab counts in one grouped read; a status with no rows counts 0. */
  private async counts(
    where: Prisma.ReferralWhereInput,
  ): Promise<ReferralCounts> {
    const groups = await this.prisma.referral.groupBy({
      by: ['status'],
      where,
      _count: { _all: true },
    });
    const counts: ReferralCounts = { waiting: 0, accepted: 0, declined: 0 };
    for (const group of groups) {
      counts[COUNTED_AS[group.status]] += group._count._all;
    }
    return counts;
  }

  /** One referral with its truck: garage and open ticket decide the side panel's action. */
  async detail(id: string, ability: AppAbility) {
    const referral = await this.prisma.referral.findUnique({
      where: { id },
      include: {
        vehicle: {
          select: {
            id: true,
            plateNumber: true,
            model: true,
            isActive: true,
            garage: { select: { id: true, name: true } },
            repairTickets: {
              where: { repairStatus: { in: OPEN_STATUSES } },
              // updatedAt: "Add to REP-…" sends it back as its stale check (AC-9)
              select: {
                id: true,
                repairNumber: true,
                repairStatus: true,
                updatedAt: true,
              },
              take: 1,
            },
          },
        },
        repairTicket: { select: { id: true, repairNumber: true } },
        photos: photosForView,
      },
    });
    if (
      !referral ||
      !inCallerGarages(ability, referral.vehicle.garage?.id ?? null)
    ) {
      throw referralNotFound();
    }
    const { vehicle } = referral;
    return {
      ...(await this.inspection(referral)),
      status: referral.status,
      rejectionReason: referral.rejectionReason,
      decidedByName: referral.decidedByName,
      decidedAt: referral.decidedAt?.toISOString() ?? null,
      repairTicket: referral.repairTicket,
      vehicle: {
        id: vehicle.id,
        plateNumber: vehicle.plateNumber,
        model: vehicle.model,
        isActive: vehicle.isActive,
        garage: vehicle.garage,
        openTicket: vehicle.repairTickets[0]
          ? {
              ...vehicle.repairTickets[0],
              updatedAt: vehicle.repairTickets[0].updatedAt.toISOString(),
            }
          : null,
      },
    };
  }

  /**
   * Spec 0052, AC-26: the referrals a ticket was opened from or had added, for anyone who can see
   * the ticket; the decision on each is left out.
   */
  async forTicket(ticketId: string, ability: AppAbility) {
    await this.attachments.findVisibleTicket(ability, ticketId);
    const referrals = await this.prisma.referral.findMany({
      where: { repairTicketId: ticketId },
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
      include: { photos: photosForView },
    });
    return {
      items: await Promise.all(referrals.map((r) => this.inspection(r))),
    };
  }

  /**
   * Spec 0052, AC-12: every photo that is not copied gets a fresh 24 hours and is tried now.
   * Answers the referral's photos as they stand.
   */
  async retryPhotos(id: string, ability: AppAbility, now = new Date()) {
    const referral = await this.prisma.referral.findUnique({
      where: { id },
      select: { vehicle: { select: { garageId: true } } },
    });
    if (!referral || !inCallerGarages(ability, referral.vehicle.garageId)) {
      throw referralNotFound();
    }
    const { count } = await this.prisma.referralPhoto.updateMany({
      where: { referralId: id, state: { in: ['FAILED', 'SKIPPED'] } },
      data: {
        state: 'PENDING',
        reason: null,
        attempts: 0,
        firstAttemptAt: null,
        nextAttemptAt: now,
        leaseUntil: null,
        lastStatusCode: null,
        lastError: null,
      },
    });
    const photos = await this.prisma.referralPhoto.findMany({
      where: { referralId: id },
      ...photosForView,
    });
    if (count > 0) this.copier.kick(id);
    return { photos: await this.photoViews(photos) };
  }

  /** Spec 0052, AC-14: what VMMS's inspection says, the same on the referral and its ticket. */
  private async inspection(
    referral: Referral & { photos: PhotoRow[] },
  ): Promise<InspectionView> {
    const details = referral.details as ReferralDetails | null;
    const [garage, photos] = await Promise.all([
      details?.garageId
        ? this.prisma.garage.findUnique({
            where: { vmmsGarageId: details.garageId },
            select: { id: true, name: true },
          })
        : null,
      this.photoViews(referral.photos),
    ]);
    return {
      id: referral.id,
      receivedAt: referral.receivedAt.toISOString(),
      workOrderNumber: referral.workOrderNumber,
      source: referral.source,
      fuelTransactionId: referral.fuelTransactionId,
      odometerReading: referral.odometerReading,
      findings: (referral.findings as StoredFinding[]).map(findingView),
      chiefMechanicRemarks: referral.chiefMechanicRemarks,
      details: details && { ...details, garage },
      photos,
      photosCut:
        referral.photosSent > photos.length
          ? { kept: photos.length, sent: referral.photosSent }
          : null,
    };
  }

  private photoViews(photos: PhotoRow[]): Promise<ReferralPhotoView[]> {
    const now = new Date();
    return Promise.all(
      photos.map(async (photo) => {
        // AC-30: once removed on the ticket it shows no picture here either
        const removed = !!photo.attachment?.deletedAt;
        const { storageKey, mimeType } = photo;
        const links =
          photo.state === 'COPIED' && !removed && storageKey && mimeType
            ? await this.attachments.referralPhotoLinks(
                { ...photo, storageKey, mimeType },
                now,
              )
            : { url: null, thumbnailUrl: null };
        return {
          id: photo.id,
          checklistItemId: photo.checklistItemId,
          fileName: photo.fileName,
          state: photo.state,
          reason: photo.reason,
          removed,
          ...links,
        };
      }),
    );
  }
}
