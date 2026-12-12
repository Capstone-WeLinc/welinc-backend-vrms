import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, ReferralStatus } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';
import { decodeCursor, encodeCursor } from '../../vrms/audit-events';
import { OPEN_STATUSES } from '../../vrms/ticket-statuses';
import type { StoredFinding } from './referral-intake';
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
  constructor(private readonly prisma: PrismaService) {}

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
      },
    });
    if (
      !referral ||
      !inCallerGarages(ability, referral.vehicle.garage?.id ?? null)
    ) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'REFERRAL_NOT_FOUND',
        message: 'This referral was not found.',
      });
    }
    const { vehicle } = referral;
    return {
      id: referral.id,
      status: referral.status,
      receivedAt: referral.receivedAt.toISOString(),
      workOrderNumber: referral.workOrderNumber,
      source: referral.source,
      fuelTransactionId: referral.fuelTransactionId,
      odometerReading: referral.odometerReading,
      findings: referral.findings as StoredFinding[],
      chiefMechanicRemarks: referral.chiefMechanicRemarks,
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
}
