import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { garageFilter, inCallerGarages } from '../../vrms/ticket-access';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';
import { whoName, type Actor } from '../../vrms/audit-events';
import { enqueueDelivery } from '../deliveries/enqueue-delivery';
import {
  normalizePlate,
  registerRequestPayload,
  registerRequestPending,
  vehicleExists,
} from './register-requests';
import type {
  CreateRegisterRequestDto,
  RegisterRequestView,
} from './register-requests.dto';

/** How far back the new ticket form lists requests (Ready ones stay a while, then drop off). */
const LIST_DAYS = 14;

/**
 * Spec 0029 (child 0005), AC-32: VRMS asks VMMS to register a truck. VMMS owns the fleet, so
 * the truck only becomes pickable when the sync brings it (`readyRegisterRequests`).
 */
@Injectable()
export class RegisterRequestsService {
  private readonly logger = new Logger(RegisterRequestsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async create(
    dto: CreateRegisterRequestDto,
    user: Actor,
    ability: AppAbility,
    now = new Date(),
  ): Promise<RegisterRequestView> {
    // Spec 0046, AC-19: a limited person asks only for their own garages
    if (dto.garageId && !inCallerGarages(ability, dto.garageId)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'OTHER_GARAGE',
        message: 'You can ask only for your own garages.',
      });
    }
    const plateNumber = normalizePlate(dto.plateNumber);
    const known = await this.prisma.vehicle.findFirst({
      where: {
        plateNumber: { equals: plateNumber, mode: 'insensitive' },
        deletedAt: null,
      },
      select: { id: true },
    });
    if (known) throw vehicleExists();
    const garage = dto.garageId
      ? await this.prisma.garage.findUnique({
          where: { id: dto.garageId },
          select: { id: true, vmmsGarageId: true },
        })
      : null;
    if (dto.garageId && !garage) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'GARAGE_NOT_FOUND',
        message: 'This garage was not found.',
      });
    }

    const requestedByName = whoName(user);
    const note = dto.note?.trim() || null;
    try {
      const id = await this.prisma.$transaction(async (tx) => {
        const row = await tx.registerRequest.create({
          data: {
            plateNumber,
            model: dto.model.trim(),
            garageId: garage?.id ?? null,
            note,
            requestedByUserId: user.sub,
            requestedByName,
            createdAt: now,
          },
          select: { id: true },
        });
        await enqueueDelivery(tx, {
          kind: 'REGISTER_REQUEST',
          registerRequestId: row.id,
          payload: registerRequestPayload({
            requestId: row.id,
            plateNumber,
            model: dto.model.trim(),
            vmmsGarageId: garage?.vmmsGarageId ?? null,
            note,
            requestedByName,
            occurredAt: now,
          }),
        });
        return row.id;
      });
      this.logger.log(`Register request for ${plateNumber} by ${user.email}`);
      return (await this.list([id]))[0];
    } catch (error) {
      // The partial unique index: one waiting request per plate (a race, or a second ask)
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw registerRequestPending();
      }
      throw error;
    }
  }

  /**
   * Waiting ones, plus those Ready in the last two weeks; newest first. Spec 0046, Coverage: a
   * limited caller (`viewer`) sees their garages' requests and their own.
   */
  async list(
    ids?: string[],
    now = new Date(),
    viewer?: { ability: AppAbility; userId: string },
  ): Promise<RegisterRequestView[]> {
    const since = new Date(now.getTime() - LIST_DAYS * 86_400_000);
    const garageId = viewer ? garageFilter(viewer.ability) : undefined;
    const rows = await this.prisma.registerRequest.findMany({
      where: ids
        ? { id: { in: ids } }
        : {
            OR: [{ status: 'WAITING' }, { readyAt: { gte: since } }],
            ...(garageId && viewer
              ? {
                  AND: [
                    {
                      OR: [{ garageId }, { requestedByUserId: viewer.userId }],
                    },
                  ],
                }
              : {}),
          },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 50,
      include: {
        garage: { select: { name: true } },
        deliveries: {
          orderBy: { seq: 'desc' },
          take: 1,
          select: { status: true },
        },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      plateNumber: r.plateNumber,
      model: r.model,
      garageName: r.garage?.name ?? null,
      note: r.note,
      requestedByName: r.requestedByName,
      status: r.status,
      vehicleId: r.vehicleId,
      deliveryStatus: r.deliveries[0]?.status ?? null,
      createdAt: r.createdAt.toISOString(),
      readyAt: r.readyAt?.toISOString() ?? null,
    }));
  }
}
