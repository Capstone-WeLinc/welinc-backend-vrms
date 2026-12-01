import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../shared/prisma.service';
import { NotificationsService } from '../notifications.service';
import type { PushDeviceReply, RegisterPushDeviceDto } from './push-device.dto';

/**
 * VRMS spec 0035, AC-18 and AC-23: the caller's phones. A token belongs to whoever registered it
 * last, so a shared garage phone moves to the person now signed in; registering again also
 * clears a DeviceNotRegistered disable. Registering works with push off, so turning it on later
 * reaches phones already registered.
 */
@Injectable()
export class PushDevicesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  async register(
    userId: string,
    dto: RegisterPushDeviceDto,
  ): Promise<PushDeviceReply> {
    const now = new Date();
    const fields = {
      authUserId: userId,
      platform: dto.platform,
      appVersion: dto.appVersion ?? null,
      deviceName: dto.deviceName ?? null,
      lastSeenAt: now,
      disabledAt: null,
      disabledReason: null,
    };
    const device = await this.prisma.pushDevice.upsert({
      where: { expoToken: dto.expoToken },
      create: { expoToken: dto.expoToken, ...fields },
      update: fields,
      select: { id: true },
    });
    return { id: device.id, pushAvailable: this.notifications.pushAvailable };
  }

  /** AC-18: only the caller's own row goes; another person's token is left alone (still 204). */
  async unregister(userId: string, expoToken: string): Promise<void> {
    await this.prisma.pushDevice.deleteMany({
      where: { expoToken, authUserId: userId },
    });
  }

  /** AC-23a: whether the caller has a phone that takes pushes, for the web's Push column. */
  async hasDevice(userId: string): Promise<boolean> {
    const found = await this.prisma.pushDevice.findFirst({
      where: { authUserId: userId, disabledAt: null },
      select: { id: true },
    });
    return found !== null;
  }
}
