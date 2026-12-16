import { describe, expect, it, jest } from '@jest/globals';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { FleetTruck } from '../../prisma/seeds/fleet';
import {
  type OpenedReferral,
  REFERRALS,
  referralPlans,
  referralTrucks,
  seedReferrals,
} from '../../prisma/seeds/integrations.seed';
import { DAY, HOUR, setStoryNow } from '../../prisma/seeds/random';

// Spec 0032, AC-16: the seeded referrals make the Referrals page look like a real inbox: several
// waiting over the garages, fresh and late, plus accepted and declined ones, on distinct trucks.

// docs/integration/demo-data.md: the VMMS demo fleet's 36 plates by garage
const DEMO_FLEET: Record<string, string[]> = {
  Marikina: [
    'NDG 5821',
    'PXW 382',
    'NCX 3359',
    'NFH 8814',
    'DCR 5096',
    'NGT 2731',
    'NJA 9468',
    'NEB 7306',
    'NBQ 1175',
    'NAG 6152',
    'NBH 3927',
    'NCL 7084',
    'NDQ 2468',
    'NEV 5531',
    'NFX 9306',
    'NGB 1749',
  ],
  'Sta. Rosa': [
    'CAK 9043',
    'TGD 908',
    'DAK 2917',
    'NIE 4482',
    'NAU 6620',
    'NKP 4027',
    'NOV 1652',
    'NHC 8820',
    'NJF 4173',
    'NKM 6395',
    'NLT 2054',
    'NMW 7618',
  ],
  Pulilan: [
    'WOB 2947',
    'NRE 471',
    'NMS 3384',
    'DFL 7790',
    'NPW 5213',
    'NQZ 8045',
    'NNA 3402',
    'NPC 5967',
  ],
};

const truck = (garage: string, plate: string) =>
  ({
    garage,
    size: 'big',
    kmPerDay: 150,
    vehicle: {
      id: `v-${plate}`,
      plateNumber: plate,
      vmmsVehicleId: `vmms-${plate}`,
      odometer: 90_000,
      garageId: garage,
    },
  }) as unknown as FleetTruck;

const fleet = Object.entries(DEMO_FLEET)
  .flatMap(([garage, plates]) => plates.map((p) => truck(garage, p)))
  .sort((a, b) => a.vehicle.plateNumber.localeCompare(b.vehicle.plateNumber));
const garageOf = new Map(fleet.map((t) => [t.vehicle.id, t.garage]));

// A Wednesday 15:00 in Manila, inside shop hours
const NOW = Date.parse('2026-12-09T07:00:00Z');

async function seeded() {
  setStoryNow(NOW);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  const written: Record<string, unknown[]> = {};
  const sink = (table: string) => ({
    createMany: ({ data }: { data: unknown[] }) => {
      written[table] = data;
      return Promise.resolve({ count: data.length });
    },
  });
  const prisma = {
    garage: {
      findMany: () =>
        Promise.resolve(
          Object.keys(DEMO_FLEET).map((id) => ({
            id,
            vmmsGarageId: `vmms-${id}`,
          })),
        ),
    },
    referral: sink('referral'),
    auditLog: sink('auditLog'),
    delivery: sink('delivery'),
  } as unknown as PrismaClient;
  // The repair seed's tickets for the accepted referrals
  const opened = new Map<number, OpenedReferral>(
    referralPlans(fleet, NOW).map((plan, i) => [
      plan.spec.n,
      {
        ticketId: `t-${plan.spec.n}`,
        repairNumber: `REP-${1000 + i}`,
        receivedAt: plan.at,
        createdAt: plan.at + HOUR,
        odometer: 50_000,
        workOrderNumber: `WO-x-${plan.spec.woSuffix}`,
      },
    ]),
  );
  await seedReferrals(prisma, NOW, fleet, opened);
  return {
    referrals: written.referral as Prisma.ReferralCreateManyInput[],
    deliveries: written.delivery as Prisma.DeliveryCreateManyInput[],
  };
}

describe('the seeded referrals (spec 0032, AC-16)', () => {
  it('keep fixed, unique numbers, work orders and plates', () => {
    const unique = (xs: unknown[]) => new Set(xs).size === xs.length;
    expect(unique(REFERRALS.map((r) => r.n))).toBe(true);
    expect(unique(REFERRALS.map((r) => r.woSuffix))).toBe(true);
    expect(unique(REFERRALS.map((r) => r.plate))).toBe(true);
    // n + 100 is the schedule id and n + 200 the fuel transaction: both stay out of 101 to 199
    expect(REFERRALS.every((r) => r.n > 100 && r.n < 200)).toBe(true);
    // The proposal's first six stay as they were
    expect(REFERRALS.slice(0, 6).map((r) => [r.n, r.plate, r.outcome])).toEqual(
      [
        [101, 'NRE 471', 'OPENED_TICKET'],
        [102, 'CAK 9043', 'OPENED_TICKET'],
        [103, 'TGD 908', 'OPENED_TICKET'],
        [104, 'NDG 5821', 'REJECTED'],
        [105, 'WOB 2947', 'WAITING'],
        [106, 'PXW 382', 'WAITING'],
      ],
    );
  });

  it('use plates of the VMMS demo fleet, so each lands on its own truck', () => {
    const plates = new Set(fleet.map((t) => t.vehicle.plateNumber));
    expect(REFERRALS.filter((r) => !plates.has(r.plate))).toEqual([]);
    const where = referralTrucks(fleet);
    for (const r of REFERRALS) {
      expect(where.get(r.n)?.vehicle.plateNumber).toBe(r.plate);
    }
  });

  it('stay on distinct trucks when their own plates are not linked', () => {
    const other = Object.entries(DEMO_FLEET).flatMap(([garage], g) =>
      Array.from({ length: 6 }, (_, i) => truck(garage, `ZZZ ${g}${i}`)),
    );
    const where = referralTrucks(other);
    expect(where.size).toBe(REFERRALS.length);
    const ids = [...where.values()].map((t) => t.vehicle.id);
    expect(new Set(ids).size).toBe(REFERRALS.length);
  });

  it('carry one to four findings each, accepted ones with matching problems', () => {
    for (const r of REFERRALS) {
      expect(r.findings.length).toBeGreaterThanOrEqual(1);
      expect(r.findings.length).toBeLessThanOrEqual(4);
      if (r.outcome === 'OPENED_TICKET')
        expect(r.problems.length).toBeGreaterThan(0);
      if (r.outcome === 'REJECTED') expect(r.rejectionReason).toBeTruthy();
    }
  });

  it('fill the inbox: waiting ones over every garage, fresh and late, and some decided', async () => {
    const { referrals, deliveries } = await seeded();
    expect(referrals).toHaveLength(REFERRALS.length);
    const waiting = referrals.filter((r) => r.status === 'WAITING');
    expect(waiting.length).toBeGreaterThanOrEqual(5);
    expect(new Set(waiting.map((r) => r.vehicleId)).size).toBe(waiting.length);
    expect(new Set(waiting.map((r) => garageOf.get(r.vehicleId)))).toEqual(
      new Set(Object.keys(DEMO_FLEET)),
    );
    const ages = waiting.map(
      (r) => (NOW - +new Date(r.receivedAt as Date)) / HOUR,
    );
    expect(ages.every((h) => h > 0)).toBe(true);
    // The web app marks a referral late after 24 hours waiting
    expect(ages.some((h) => h > 24)).toBe(true);
    expect(ages.some((h) => h <= 6)).toBe(true);
    // Child 0005, AC-30: the fuel anomaly one stays
    expect(waiting.some((r) => r.source === 'FUEL_ANOMALY')).toBe(true);
    expect(waiting.map((r) => (r.findings as unknown[]).length).sort()).toEqual(
      expect.arrayContaining([1, 2, 3, 4]),
    );
    // Accepted and Declined have more than one each
    const count = (s: string) => referrals.filter((r) => r.status === s).length;
    expect(count('OPENED_TICKET')).toBeGreaterThanOrEqual(4);
    expect(count('REJECTED')).toBeGreaterThanOrEqual(2);
    // One delivery per decided referral, none for the waiting ones
    expect(deliveries).toHaveLength(referrals.length - waiting.length);
    expect(waiting.every((r) => !r.decidedAt)).toBe(true);
    // Received inside the year's window
    expect(
      referrals.every((r) => NOW - +new Date(r.receivedAt as Date) < 365 * DAY),
    ).toBe(true);
  });

  // covers: spec 0052 AC-36
  it('give one waiting inspection its full details, the fuel anomaly its fill up, and one ticket its photos', async () => {
    const { referrals } = await seeded();
    const full = REFERRALS.find((r) => r.outcome === 'WAITING' && r.inspection);
    expect(full?.photos).toHaveLength(2);
    const readings = full!.findings.flatMap((f) => f.measurement ?? []);
    expect(readings.some((m) => m.min !== null && m.value < m.min)).toBe(true);
    const row = referrals.find((r) => r.workOrderNumber?.endsWith('9007'));
    expect(row?.details).toMatchObject({
      priority: 'HIGH',
      garageId: expect.stringMatching(/^vmms-/) as unknown,
      inspectedAt: expect.any(String) as unknown,
    });
    expect(
      referrals.find((r) => r.source === 'FUEL_ANOMALY')?.details,
    ).toMatchObject({
      fuel: { entryDate: '2026-12-09', liters: 212, thresholdPercent: 20 },
    });
    expect(
      REFERRALS.some((r) => r.outcome === 'OPENED_TICKET' && r.photos?.length),
    ).toBe(true);
  });
});
