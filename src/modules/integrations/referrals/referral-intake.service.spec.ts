import {
  ConflictException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { PrismaService } from '../../../shared/prisma.service';
import { FakeNotifications } from '../../notifications/notifications.fake';
import { FleetUnavailableError } from '../fleet/vmms-fleet.client';
import type { VmmsFleetClient } from '../fleet/vmms-fleet.client';
import { payloadHash } from './referral-intake';
import { ReferralIntakeService } from './referral-intake.service';
import type { ReferralPhotoWorker } from './referral-photos.worker';
import type { RepairReferralDto } from './repair-referral.dto';

// covers: spec 0031 AC-1, AC-2 and AC-3 (the people who can respond hear of a referral, once)
// and spec 0029 AC-6 (a resend never reaches the notify call)

const NOW = new Date('2026-11-28T02:00:00.000Z');

const body: RepairReferralDto = {
  referralId: '7d4f6a8e-1c2b-4f3a-9e8d-0a1b2c3d4e5f',
  vmmsVehicleId: '0b5e1f2a-3c4d-4e5f-8a9b-1c2d3e4f5a6b',
  vehiclePlate: 'NBX 4821',
  maintenanceScheduleId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
  workOrderNumber: 'WO-2026-0412',
  odometerReading: 84210,
  findings: [
    {
      checklistItemId: 'brake-pads',
      label: 'Brake pads',
      note: 'Worn to 2 mm',
    },
  ],
  chiefMechanicRemarks: null,
};

const refusal = (call: Promise<unknown>): Promise<HttpException> =>
  call.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: HttpException) => error,
  );

function setup(
  opts: {
    stored?: { status: string; payloadHash: string } | null;
    knownTruck?: boolean;
    fleetDown?: boolean;
  } = {},
) {
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    referral: { create: jest.fn().mockResolvedValue({}) },
    referralPhoto: { createMany: jest.fn().mockResolvedValue({}) },
    // Spec 0046, AC-20: the truck's home garage goes on the notice
    vehicle: { findUnique: jest.fn().mockResolvedValue({ garageId: 'g1' }) },
  };
  const prisma = {
    referral: { findUnique: jest.fn().mockResolvedValue(opts.stored ?? null) },
    vehicle: {
      findUnique: jest
        .fn()
        .mockResolvedValue(opts.knownTruck === false ? null : { id: 'v1' }),
    },
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const fleet = {
    vehicle: jest.fn().mockRejectedValue(new FleetUnavailableError('timeout')),
  };
  if (!opts.fleetDown) fleet.vehicle.mockReset();
  const notifications = new FakeNotifications();
  const photos = { kick: jest.fn() };
  const service = new ReferralIntakeService(
    prisma as unknown as PrismaService,
    fleet as unknown as VmmsFleetClient,
    notifications.asService(),
    photos as unknown as ReferralPhotoWorker,
  );
  return { photos, service, prisma, tx, notifications };
}

describe('ReferralIntakeService.receive', () => {
  it('tells the people who can respond, as VMMS, once, inside the same transaction', async () => {
    const { service, tx, notifications } = setup();
    await expect(service.receive(body, body, NOW)).resolves.toEqual({
      referralId: body.referralId,
      status: 'WAITING',
      duplicate: false,
    });
    expect(tx.referral.create).toHaveBeenCalledTimes(1);
    expect(notifications.calls).toEqual([
      {
        actor: { userId: null, name: 'VMMS' },
        events: [
          {
            type: 'referral.received',
            referralId: body.referralId,
            garageId: 'g1',
          },
        ],
      },
    ]);
  });

  it('sends no notification for a resend, and none for a changed body under the same id', async () => {
    const resend = setup({
      stored: { status: 'WAITING', payloadHash: payloadHash(body) },
    });
    await expect(resend.service.receive(body, body, NOW)).resolves.toEqual({
      referralId: body.referralId,
      status: 'WAITING',
      duplicate: true,
    });
    expect(resend.prisma.$transaction).not.toHaveBeenCalled();
    expect(resend.notifications.calls).toEqual([]);

    const changed = { ...body, workOrderNumber: 'WO-OTHER' };
    const error = await refusal(resend.service.receive(changed, changed, NOW));
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ code: 'REFERRAL_ID_REUSED' });
    expect(resend.notifications.calls).toEqual([]);
  });

  it('sends no notification when VMMS cannot confirm an unknown truck (503 VMMS_UNAVAILABLE)', async () => {
    const { service, notifications, tx } = setup({
      knownTruck: false,
      fleetDown: true,
    });
    const error = await refusal(service.receive(body, body, NOW));
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error.getResponse()).toMatchObject({ code: 'VMMS_UNAVAILABLE' });
    expect(tx.referral.create).not.toHaveBeenCalled();
    expect(notifications.calls).toEqual([]);
  });

  // covers: spec 0052 AC-4 (store side), AC-6 and AC-9
  it('stores the details and one PENDING row per kept photo with the referral', async () => {
    const item = '11111111-1111-4111-8111-111111111111';
    const dto: RepairReferralDto = {
      ...body,
      findings: [{ checklistItemId: item, label: 'Brake pads', note: null }],
      photos: [
        {
          photoId: '33333333-3333-4333-8333-333333333333',
          checklistItemId: item,
          fileName: 'pads.jpg',
        },
      ],
      inspection: { scheduleTitle: 'PMS 10,000 km' },
    };
    const { service, tx, photos } = setup();
    await service.receive(dto, dto, NOW);
    expect(photos.kick).toHaveBeenCalledWith(dto.referralId);
    expect(tx.referral.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        photosSent: 1,
        details: expect.objectContaining({
          scheduleTitle: 'PMS 10,000 km',
        }) as unknown,
      }) as unknown,
    });
    expect(tx.referralPhoto.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          referralId: dto.referralId,
          vmmsPhotoId: '33333333-3333-4333-8333-333333333333',
          checklistLabel: 'Brake pads',
          position: 0,
        }),
      ],
    });
  });
});
