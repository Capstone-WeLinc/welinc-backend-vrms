import { NotFoundException } from '@nestjs/common';
import { buildAbility } from '../../auth/permissions/ability.factory';
import { defaultAbility } from '../../auth/permissions/permissions.fake';
import { UserRole } from '../../auth/built-in-roles.testing';
import type { PrismaService } from '../../shared/prisma.service';
import type { BmsScheduleClient } from '../integrations/bms/bms-schedule.client';
import { matchBmsDriver, pickPrefill, tripAt } from './last-driver';
import { LastDriverService } from './last-driver.service';

// covers: spec 0052 AC-37, AC-39, AC-40, AC-41 (the driver a new ticket starts with)

const drivers = [
  { id: 'd1', name: 'Juan Dela Cruz', licenseNumber: 'A01-23-456789' },
  { id: 'd2', name: 'Maria Santos', licenseNumber: 'B02-24-111111' },
  { id: 'd3', name: 'Maria  santos', licenseNumber: 'C03-25-222222' },
];

describe('pickPrefill (AC-40)', () => {
  it('takes the newer of the trip and the ticket, the ticket on a tie', () => {
    const ticket = { at: '2026-11-02T00:00:00.000Z' };
    expect(pickPrefill({ endedAt: '2026-12-14T00:00:00.000Z' }, ticket)).toBe(
      'LAST_TRIP',
    );
    expect(
      pickPrefill(
        { endedAt: '2026-11-02T00:00:00.000Z' },
        { at: '2026-12-14T00:00:00.000Z' },
      ),
    ).toBe('LAST_TICKET');
    expect(pickPrefill({ endedAt: ticket.at }, ticket)).toBe('LAST_TICKET');
    expect(pickPrefill(null, ticket)).toBe('LAST_TICKET');
    expect(pickPrefill({ endedAt: ticket.at }, null)).toBe('LAST_TRIP');
    expect(pickPrefill(null, null)).toBeNull();
  });
});

describe('matchBmsDriver (AC-41)', () => {
  it('matches by license, trimmed and upper cased', () => {
    expect(
      matchBmsDriver(
        { driverName: 'Someone Else', licenseNumber: 'a01-23-456789 ' },
        drivers,
      )?.id,
    ).toBe('d1');
  });

  it('matches one name when there is no license, ignoring case and repeated spaces', () => {
    expect(
      matchBmsDriver(
        { driverName: 'juan  dela cruz', licenseNumber: null },
        drivers,
      )?.id,
    ).toBe('d1');
  });

  it('is no match for two name matches or an inactive license', () => {
    expect(
      matchBmsDriver(
        { driverName: 'Maria Santos', licenseNumber: null },
        drivers,
      ),
    ).toBeNull();
    // Inactive drivers are not in the list passed in
    expect(
      matchBmsDriver(
        { driverName: 'Pedro Reyes', licenseNumber: 'D04-26-333333' },
        drivers,
      ),
    ).toBeNull();
  });
});

describe('tripAt (AC-39, AC-41)', () => {
  const trip = {
    bookingNumber: 'BN-1',
    driverName: 'Pedro Reyes',
    licenseNumber: 'not-a-license',
    endedAt: '2026-12-14T02:00:00.000Z',
  };

  it('drops a trip that ended after the moment', () => {
    expect(tripAt(trip, new Date('2026-12-13T00:00:00Z'), drivers)).toBeNull();
  });

  it('sends a license only in the LTO format, and no driverId when unmatched', () => {
    const now = new Date('2026-12-15T00:00:00Z');
    expect(tripAt(trip, now, drivers)).toMatchObject({
      driverId: null,
      name: 'Pedro Reyes',
      licenseNumber: null,
    });
    expect(
      tripAt({ ...trip, licenseNumber: 'd04-26-333333' }, now, drivers)
        ?.licenseNumber,
    ).toBe('D04-26-333333');
  });
});

describe('LastDriverService (AC-37, AC-39)', () => {
  const garage = 'g1';
  const admin = {
    sub: '00000000-0000-4000-8000-000000000002',
    email: 'a@welinc.com',
    name: 'Admin',
    roles: [{ role: UserRole.ADMIN, system: 'VRMS' }],
    system: 'VRMS',
  };
  const now = new Date('2026-12-16T00:00:00Z');

  function setup(
    over: {
      vmmsVehicleId?: string | null;
      trip?: () => Promise<unknown>;
      referral?: unknown;
    } = {},
  ) {
    const prisma = {
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          vmmsVehicleId:
            over.vmmsVehicleId === undefined ? 'vv1' : over.vmmsVehicleId,
          garageId: garage,
        }),
      },
      referral: {
        findUnique: jest.fn().mockResolvedValue(over.referral ?? null),
      },
      repairTicket: {
        findFirst: jest.fn().mockResolvedValue({
          createdAt: new Date('2026-11-02T00:00:00Z'),
          repairNumber: 'REP-1',
          driver: { ...drivers[0], isActive: true, deletedAt: null },
        }),
      },
      driver: { findMany: jest.fn().mockResolvedValue(drivers) },
    };
    const bms = {
      lastTrip: jest.fn(over.trip ?? (() => Promise.resolve(undefined))),
    };
    const service = new LastDriverService(
      prisma as unknown as PrismaService,
      bms as unknown as BmsScheduleClient,
    );
    return { prisma, bms, service };
  }

  it('falls back to the last ticket within the budget when BMS has no route, is slow or answers badly', async () => {
    jest.useFakeTimers();
    try {
      const down = setup();
      await expect(
        down.service.read('v1', undefined, defaultAbility(admin), now),
      ).resolves.toMatchObject({
        bms: 'UNAVAILABLE',
        lastTrip: null,
        prefill: 'LAST_TICKET',
        lastTicket: { driverId: 'd1', repairNumber: 'REP-1' },
      });

      const slow = setup({ trip: () => new Promise(() => undefined) });
      const pending = slow.service.read(
        'v1',
        undefined,
        defaultAbility(admin),
        now,
      );
      await jest.advanceTimersByTimeAsync(3_600);
      await expect(pending).resolves.toMatchObject({
        bms: 'UNAVAILABLE',
        prefill: 'LAST_TICKET',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('prefills the trip when it is newer, matched to the VRMS driver', async () => {
    const { service, bms } = setup({
      trip: () =>
        Promise.resolve({
          bookingNumber: 'BN-9',
          driverName: 'maria santos',
          licenseNumber: 'B02-24-111111',
          endedAt: '2026-12-14T02:00:00.000Z',
        }),
    });
    const out = await service.read('v1', undefined, defaultAbility(admin), now);
    expect(out).toMatchObject({
      bms: 'OK',
      prefill: 'LAST_TRIP',
      lastTrip: { driverId: 'd2', bookingNumber: 'BN-9' },
    });
    expect(bms.lastTrip).toHaveBeenCalledWith('vv1', now);
  });

  it('says NOT_LINKED for a truck without a VMMS id and never asks BMS', async () => {
    const { service, bms } = setup({ vmmsVehicleId: null });
    const out = await service.read('v1', undefined, defaultAbility(admin), now);
    expect(out).toMatchObject({ bms: 'NOT_LINKED', prefill: 'LAST_TICKET' });
    expect(bms.lastTrip).not.toHaveBeenCalled();
  });

  it('asks BMS as of the referral, and answers 404 for a referral the caller cannot read', async () => {
    const received = new Date('2026-12-10T00:00:00Z');
    const ok = setup({
      referral: { receivedAt: received, vehicle: { garageId: garage } },
    });
    await ok.service.read('v1', 'r1', defaultAbility(admin), now);
    expect(ok.bms.lastTrip).toHaveBeenCalledWith('vv1', received);

    const other = setup({
      referral: { receivedAt: received, vehicle: { garageId: 'g2' } },
    });
    const limited = buildAbility(
      admin.sub,
      new Set(['ticket.create', 'ticket.view_all']),
      [garage],
    );
    await expect(
      other.service.read('v1', 'r1', limited, now),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('uses the inspection time of a referral, and its received time without a valid one', async () => {
    const received = new Date('2026-12-10T06:00:00Z');
    const askedAt = async (details: unknown) => {
      const { service, bms, prisma } = setup({
        referral: {
          receivedAt: received,
          details,
          vehicle: { garageId: garage },
        },
      });
      await service.read('v1', 'r1', defaultAbility(admin), now);
      const [[, before]] = bms.lastTrip.mock.calls as unknown as [
        [string, Date],
      ];
      // The truck's last ticket is read as of the same moment
      expect(
        JSON.stringify(prisma.repairTicket.findFirst.mock.calls),
      ).toContain(before.toISOString());
      return before;
    };
    expect(await askedAt({ inspectedAt: '2026-12-10T01:30:00.000Z' })).toEqual(
      new Date('2026-12-10T01:30:00.000Z'),
    );
    for (const details of [
      null,
      {},
      { inspectedAt: null },
      { inspectedAt: 'yesterday' },
      { fuel: { liters: 120 } },
    ]) {
      expect(await askedAt(details)).toEqual(received);
    }
  });
});
