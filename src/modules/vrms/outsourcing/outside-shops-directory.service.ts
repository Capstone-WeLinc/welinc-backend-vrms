import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  type AppAbility,
  canViewCosts,
} from '../../../auth/permissions/ability.factory';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';
import { pickedTicketWhere, readableTickets } from '../ticket-access';
import { OutsideShopsService } from '../../integrations/fleet/outside-shops.service';
import type { OutsideShop } from '../../integrations/fleet/vmms-fleet.client';
import { OPEN_JOB_STATES, jobOrderNumber } from './outsource-rules';
import {
  SHOP_PERIODS,
  type ShopPeriod,
  periodStart,
  shopNumbers,
} from './shop-stats';

/** 0001 AC-12: a shop's jobs, 20 a page by default, at most 50. */
const JOBS_DEFAULT = 20;
const JOBS_MAX = 50;

/**
 * Spec 0038, 0001 AC-9 to AC-12: the Outside shops section. VMMS owns the shop facts; VRMS adds
 * the numbers only it has. Shop jobs are reached through tickets, so it needs ticket.view_all
 * beside ticket.outsource (the route's key).
 */
@Injectable()
export class OutsideShopsDirectoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly shops: OutsideShopsService,
  ) {}

  async list(
    period: string | undefined,
    ability: AppAbility,
    now = new Date(),
    garageId?: string,
  ) {
    this.requireViewAll(ability);
    const tickets = this.jobTickets(ability, garageId);
    const chosen = (period ?? 'quarter') as ShopPeriod;
    if (!SHOP_PERIODS.includes(chosen)) {
      throw new BadRequestException({
        statusCode: 400,
        message: `Pick a period: ${SHOP_PERIODS.join(', ')}.`,
      });
    }
    const from = periodStart(chosen, now);
    const [vmms, jobs] = await Promise.all([
      this.vmmsShops(),
      this.prisma.outsourcedJob.findMany({
        where: {
          repairTicket: tickets,
          ...(from
            ? {
                OR: [
                  { sentAt: { gte: from } },
                  { state: { in: OPEN_JOB_STATES } },
                ],
              }
            : {}),
        },
        select: {
          vmmsProviderId: true,
          shopName: true,
          state: true,
          sentAt: true,
          expectedAt: true,
          returnedAt: true,
          finalCost: true,
          returnedCount: true,
        },
      }),
    ]);
    const numbers = shopNumbers(jobs, from);
    const seesSpend =
      canViewCosts(ability) ||
      ability.can('ticket.outsource.costs', 'Permission');
    const empty = {
      jobsSent: 0,
      atShopNow: 0,
      closedJobs: 0,
      avgDaysAtShop: null,
      avgDaysPromised: null,
      onTimeShare: null,
      spend: 0,
      sentBack: 0,
    };
    const row = (
      id: string,
      name: string,
      listed: boolean,
      shop: OutsideShop | null,
    ) => {
      const n = numbers.get(id) ?? empty;
      const contact =
        shop && (shop.contactPerson || shop.phone || shop.address)
          ? {
              contactPerson: shop.contactPerson ?? null,
              phone: shop.phone ?? null,
              address: shop.address ?? null,
            }
          : null;
      return {
        vmmsProviderId: id,
        name,
        listed,
        contact,
        jobsSent: n.jobsSent,
        atShopNow: n.atShopNow,
        closedJobs: n.closedJobs,
        avgDaysAtShop: n.avgDaysAtShop,
        avgDaysPromised: n.avgDaysPromised,
        onTimeShare: n.onTimeShare,
        spend: seesSpend ? n.spend : null,
        sentBack: n.sentBack,
      };
    };
    const listed = (vmms?.shops ?? []).map((s) => row(s.id, s.name, true, s));
    const listedIds = new Set(listed.map((s) => s.vmmsProviderId));
    // 0001 AC-9: shops with VRMS jobs that VMMS no longer lists, by their snapshot name. While
    // VMMS can't be reached at all, every shop shows from its jobs and the list says so
    const unlisted = [...numbers.entries()]
      .filter(([id]) => !listedIds.has(id))
      .map(([id, n]) => row(id, n.name, vmms === null, null))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      period: chosen,
      stale: vmms === null || vmms.stale,
      vmmsReached: vmms !== null,
      shops: [...listed, ...unlisted],
    };
  }

  /** 0001 AC-12: one shop's jobs, newest first, keyset paged by job id. */
  async jobs(
    vmmsProviderId: string,
    cursor: string | undefined,
    limit: number | undefined,
    ability: AppAbility,
    garageId?: string,
  ) {
    this.requireViewAll(ability);
    const take = Math.min(Math.max(limit ?? JOBS_DEFAULT, 1), JOBS_MAX);
    const rows = await this.prisma.outsourcedJob.findMany({
      where: {
        vmmsProviderId,
        repairTicket: this.jobTickets(ability, garageId),
      },
      orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        sequence: true,
        state: true,
        sentAt: true,
        expectedAt: true,
        returnedAt: true,
        finalCost: true,
        repairTicket: {
          select: {
            id: true,
            repairNumber: true,
            vehicle: { select: { plateNumber: true } },
          },
        },
      },
    });
    const seesSpend =
      canViewCosts(ability) ||
      ability.can('ticket.outsource.costs', 'Permission');
    const page = rows.slice(0, take);
    return {
      data: page.map((j) => ({
        jobId: j.id,
        jobOrderNumber: jobOrderNumber(j.repairTicket.repairNumber, j.sequence),
        ticketId: j.repairTicket.id,
        plate: j.repairTicket.vehicle.plateNumber,
        state: j.state,
        sentAt: j.sentAt.toISOString(),
        expectedAt: j.expectedAt.toISOString(),
        returnedAt: j.returnedAt?.toISOString() ?? null,
        finalCost:
          seesSpend && j.finalCost != null ? Number(j.finalCost) : null,
      })),
      nextCursor: rows.length > take ? page[page.length - 1].id : null,
    };
  }

  /**
   * Spec 0046, Coverage and AC-12: the tickets whose jobs count, the ones the caller may read in
   * the picked garage. requireViewAll runs first, so the read scope is never empty here.
   */
  private jobTickets(
    ability: AppAbility,
    garageId: string | undefined,
  ): Prisma.RepairTicketWhereInput {
    return {
      AND: [
        readableTickets(ability) ?? { id: { in: [] } },
        pickedTicketWhere(ability, garageId),
      ],
    };
  }

  private requireViewAll(ability: AppAbility) {
    if (!ability.can('ticket.view_all', 'Permission')) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Outside shops need access to every ticket.',
      });
    }
  }

  /** VMMS's list (kept or live); null when VMMS can't be reached and nothing is kept. */
  private async vmmsShops() {
    try {
      return await this.shops.list();
    } catch (error) {
      if (error instanceof ServiceUnavailableException) return null;
      throw error;
    }
  }
}
