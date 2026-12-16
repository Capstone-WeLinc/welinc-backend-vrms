import { Injectable, NotFoundException } from '@nestjs/common';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import {
  BmsScheduleClient,
  type BmsLastTrip,
} from '../integrations/bms/bms-schedule.client';
import {
  leanInstant,
  type ReferralDetails,
} from '../integrations/referrals/referral-intake';
import { lastTicketDriver } from './config/config.service';
import {
  pickPrefill,
  tripAt,
  type LastTicket,
  type LastTrip,
  type Prefill,
} from './last-driver';
import { inCallerGarages } from './ticket-access';

/** The route answers within this, whatever BMS does (spec 0052, AC-39). */
export const LAST_DRIVER_BUDGET_MS = 3_500;

export type LastDriverAnswer = {
  bms: 'OK' | 'UNAVAILABLE' | 'NOT_LINKED';
  lastTrip: LastTrip | null;
  lastTicket: LastTicket | null;
  prefill: Prefill;
};

/**
 * Spec 0052, AC-37 to AC-41: the truck's two driver candidates for a new ticket and which one to
 * prefill. Reads only; a driver row is added when the ticket is saved (AC-45).
 */
@Injectable()
export class LastDriverService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bms: BmsScheduleClient,
  ) {}

  async read(
    vehicleId: string,
    referralId: string | undefined,
    ability: AppAbility,
    now = new Date(),
  ): Promise<LastDriverAnswer> {
    const vehicle = await this.prisma.vehicle.findFirst({
      where: { id: vehicleId, isActive: true, deletedAt: null },
      select: { vmmsVehicleId: true, garageId: true },
    });
    if (!vehicle || !inCallerGarages(ability, vehicle.garageId)) {
      throw new NotFoundException('Vehicle not found');
    }
    const moment = referralId
      ? await this.referralMoment(referralId, ability)
      : now;

    const [ticket, drivers] = await Promise.all([
      lastTicketDriver(this.prisma, vehicleId, moment),
      this.prisma.driver.findMany({
        where: { isActive: true, deletedAt: null },
        select: { id: true, name: true, licenseNumber: true },
      }),
    ]);

    const lastTicket: LastTicket | null = ticket
      ? {
          driverId: ticket.id,
          name: ticket.name,
          licenseNumber: ticket.licenseNumber,
          at: ticket.at,
          repairNumber: ticket.repairNumber,
        }
      : null;
    let bms: LastDriverAnswer['bms'] = 'NOT_LINKED';
    let lastTrip: LastTrip | null = null;
    if (vehicle.vmmsVehicleId) {
      const answer = await this.askBms(vehicle.vmmsVehicleId, moment);
      bms = answer === undefined ? 'UNAVAILABLE' : 'OK';
      lastTrip = tripAt(answer, moment, drivers);
    }
    return {
      bms,
      lastTrip,
      lastTicket,
      prefill: pickPrefill(lastTrip, lastTicket),
    };
  }

  /** Undefined when BMS can't answer in time; never throws. */
  private async askBms(
    vmmsVehicleId: string,
    before: Date,
  ): Promise<BmsLastTrip | null | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), LAST_DRIVER_BUDGET_MS);
    });
    try {
      return await Promise.race([
        this.bms.lastTrip(vmmsVehicleId, before).catch(() => undefined),
        late,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The referral's moment, readable only as the referral detail is (AC-37): when VMMS inspected the
   * truck, else when the referral came in, which retries can make hours later.
   */
  private async referralMoment(
    referralId: string,
    ability: AppAbility,
  ): Promise<Date> {
    const referral = await this.prisma.referral.findUnique({
      where: { id: referralId },
      select: {
        receivedAt: true,
        details: true,
        vehicle: { select: { garageId: true } },
      },
    });
    if (!referral || !inCallerGarages(ability, referral.vehicle.garageId)) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'REFERRAL_NOT_FOUND',
        message: 'This referral was not found.',
      });
    }
    const details = referral.details as ReferralDetails | null;
    const inspectedAt = leanInstant(details?.inspectedAt);
    return inspectedAt ? new Date(inspectedAt) : referral.receivedAt;
  }
}
