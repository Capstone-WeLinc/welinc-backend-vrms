import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, type ReferralStatus } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';
import { applyFleetVehicle } from '../fleet/fleet-apply';
import {
  FleetUnavailableError,
  VmmsFleetClient,
  type FleetVehicle,
} from '../fleet/vmms-fleet.client';
import {
  keptPhotos,
  payloadHash,
  referralSourceProblem,
  storedDetails,
  storedReferral,
} from './referral-intake';
import { ReferralPhotoWorker } from './referral-photos.worker';
import type { RepairReferralDto } from './repair-referral.dto';
import { NotificationsService } from '../../notifications/notifications.service';
import { publish, queueMessage } from '../../notifications/notify-channel';

export type IntakeAnswer = {
  referralId: string;
  status: ReferralStatus;
  duplicate: boolean;
};

/**
 * Spec 0029 (child 0002), AC-6: stores a VMMS referral as `WAITING`. The referral id is the key,
 * so a resend with the same body answers the first answer again and a changed body is refused.
 */
@Injectable()
export class ReferralIntakeService {
  private readonly logger = new Logger(ReferralIntakeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fleet: VmmsFleetClient,
    private readonly notifications: NotificationsService,
    private readonly photos: ReferralPhotoWorker,
  ) {}

  async receive(
    dto: RepairReferralDto,
    rawBody: unknown,
    now = new Date(),
  ): Promise<IntakeAnswer> {
    // Child 0005, AC-30: the links the source needs, before anything is read or stored
    const problem = referralSourceProblem(dto);
    if (problem) throw problem;
    const hash = payloadHash(rawBody);
    const seen = await this.existing(dto.referralId, hash);
    if (seen) return seen;

    // A truck VRMS hasn't copied yet: read it fresh before the transaction (child 0001)
    let fresh: FleetVehicle | null = null;
    const known = await this.prisma.vehicle.findUnique({
      where: { vmmsVehicleId: dto.vmmsVehicleId },
      select: { id: true },
    });
    if (!known) {
      try {
        fresh = await this.fleet.vehicle(dto.vmmsVehicleId);
      } catch (error) {
        if (!(error instanceof FleetUnavailableError)) throw error;
        // VMMS can't confirm the truck now; a 503 makes VMMS's sender retry
        this.logger.warn(
          `Referral ${dto.referralId}: truck lookup failed (${error.reason})`,
        );
        throw new ServiceUnavailableException({
          statusCode: 503,
          code: 'VMMS_UNAVAILABLE',
          message: "VMMMS can't be reached to confirm the truck. Try again.",
        });
      }
      if (!fresh) throw vehicleNotFound();
    }

    const text = storedReferral(dto);
    // Spec 0052, AC-1 to AC-7: the details and the photos VRMS keeps
    const details = storedDetails(dto);
    const photos = keptPhotos(dto, text.findings);
    try {
      const answer = await this.prisma.$transaction(async (tx) => {
        const vehicleId =
          known?.id ??
          (await applyFleetVehicle(tx, fresh!, now)).localId ??
          null;
        if (!vehicleId) throw vehicleNotFound();
        await tx.referral.create({
          data: {
            id: dto.referralId,
            vehicleId,
            vmmsVehicleId: dto.vmmsVehicleId,
            vehiclePlate: text.vehiclePlate,
            source: dto.source ?? 'INSPECTION',
            fuelTransactionId: dto.fuelTransactionId ?? null,
            maintenanceScheduleId: dto.maintenanceScheduleId ?? null,
            workOrderNumber: text.workOrderNumber,
            odometerReading: dto.odometerReading,
            findings: text.findings,
            chiefMechanicRemarks: text.chiefMechanicRemarks,
            receivedAt: now,
            payloadHash: hash,
            details: details ?? Prisma.DbNull,
            photosSent: photos.eligible,
          },
        });
        // Spec 0052, AC-9: one PENDING row per kept photo, copied after the commit
        if (photos.kept.length) {
          await tx.referralPhoto.createMany({
            data: photos.kept.map((photo) => ({
              id: randomUUID(),
              referralId: dto.referralId,
              ...photo,
              nextAttemptAt: now,
            })),
          });
        }
        await publish(tx, [queueMessage('referrals')]);
        // Spec 0031: integration.respond holders hear of it; a resend never reaches here.
        // Spec 0046, AC-20: by the truck's home garage (none: only unlimited holders)
        const truck = await tx.vehicle.findUnique({
          where: { id: vehicleId },
          select: { garageId: true },
        });
        await this.notifications.notify(tx, { userId: null, name: 'VMMS' }, [
          {
            type: 'referral.received',
            referralId: dto.referralId,
            garageId: truck?.garageId ?? undefined,
          },
        ]);
        return {
          referralId: dto.referralId,
          status: 'WAITING' as const,
          duplicate: false,
        };
      });
      // AC-9: tried at once, never awaited by the 202; the worker picks up whatever is left
      if (photos.kept.length) this.photos.kick(dto.referralId);
      return answer;
    } catch (error) {
      // Two copies of the same referral raced; the first won, so answer as a resend
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const raced = await this.existing(dto.referralId, hash);
        if (raced) return raced;
      }
      throw error;
    }
  }

  private async existing(
    referralId: string,
    hash: string,
  ): Promise<IntakeAnswer | null> {
    const row = await this.prisma.referral.findUnique({
      where: { id: referralId },
      select: { status: true, payloadHash: true },
    });
    if (!row) return null;
    if (row.payloadHash !== hash) {
      throw new ConflictException({
        statusCode: 409,
        code: 'REFERRAL_ID_REUSED',
        message: 'This referral id was already received with a different body.',
      });
    }
    return { referralId, status: row.status, duplicate: true };
  }
}

const vehicleNotFound = () =>
  new UnprocessableEntityException({
    statusCode: 422,
    code: 'VEHICLE_NOT_FOUND',
    message: 'VMMMS has no truck with this id.',
  });
