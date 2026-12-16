import { ValidationPipe } from '@nestjs/common';
import {
  keptPhotos,
  payloadHash,
  storedDetails,
  storedFindingDetails,
  storedFuel,
  storedInspection,
  storedReferral,
} from './referral-intake';
import { RepairReferralDto } from './repair-referral.dto';

// covers: spec 0052 AC-1 to AC-8 (what route 1 takes, what it ignores, and the lenient readers)

const ITEM = '11111111-1111-4111-8111-111111111111';
const OTHER_ITEM = '22222222-2222-4222-8222-222222222222';
const photoId = (n: number) =>
  `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
const photo = (n: number, checklistItemId = ITEM) => ({
  photoId: photoId(n),
  checklistItemId,
  fileName: `photo-${n}.jpg`,
});

const body = (over: Record<string, unknown> = {}) => ({
  referralId: '7d4f6a8e-1c2b-4f3a-9e8d-0a1b2c3d4e5f',
  vmmsVehicleId: '0b5e1f2a-3c4d-4e5f-8a9b-1c2d3e4f5a6b',
  vehiclePlate: 'NBX 4821',
  maintenanceScheduleId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
  workOrderNumber: 'WO-2026-0412',
  odometerReading: 84210,
  findings: [{ checklistItemId: ITEM, label: 'Brake pads', note: null }],
  chiefMechanicRemarks: null,
  ...over,
});

// The same options as main.ts
const pipe = new ValidationPipe({
  forbidNonWhitelisted: true,
  transform: true,
  whitelist: true,
});
const parse = (value: unknown): Promise<RepairReferralDto> =>
  pipe.transform(value, { type: 'body', metatype: RepairReferralDto });
const kept = async (value: unknown) => {
  const dto = await parse(value);
  return keptPhotos(dto, storedReferral(dto).findings);
};

describe('route 1 body (AC-1, AC-4, AC-8)', () => {
  it('takes a body as today, with no photos and with three', async () => {
    expect((await kept(body())).kept).toEqual([]);
    expect((await kept(body({ photos: [] }))).kept).toEqual([]);
    const three = await kept(body({ photos: [photo(1), photo(2), photo(3)] }));
    expect(three.kept.map((p) => p.position)).toEqual([0, 1, 2]);
    expect(three.kept[0]).toEqual({
      vmmsPhotoId: photoId(1),
      checklistItemId: ITEM,
      checklistLabel: 'Brake pads',
      fileName: 'photo-1.jpg',
      position: 0,
    });
  });

  it('refuses a photo id that is not a uuid and an unknown top level field', async () => {
    await expect(
      parse(body({ photos: [{ ...photo(1), photoId: 'x' }] })),
    ).rejects.toMatchObject({ status: 400 });
    await expect(parse(body({ driverName: 'x' }))).rejects.toMatchObject({
      status: 400,
    });
  });

  it('ignores unknown keys inside inspection, fuel and measurement', async () => {
    const dto = await parse(
      body({
        inspection: { scheduleTitle: 'PMS', severity: 'x' },
        findings: [
          {
            checklistItemId: ITEM,
            label: 'Brake pads',
            note: null,
            measurement: { value: 2, colour: 'red' },
          },
        ],
      }),
    );
    expect(storedDetails(dto)).toMatchObject({ scheduleTitle: 'PMS' });
    expect(storedDetails(dto)).not.toHaveProperty('severity');
    expect(storedReferral(dto).findings[0].measurement).toEqual({
      label: null,
      unit: null,
      value: 2,
      min: null,
      max: null,
    });
  });

  it('never refuses a finding detail of the wrong type', async () => {
    const dto = await parse(
      body({
        findings: [
          {
            checklistItemId: ITEM,
            label: 'Brake pads',
            note: null,
            mechanicNote: 5,
            measurement: 'worn',
            quantity: { n: 2 },
          },
        ],
      }),
    );
    expect(storedReferral(dto).findings[0]).toEqual({
      checklistItemId: ITEM,
      label: 'Brake pads',
      note: null,
    });
  });
});

describe('keptPhotos (AC-1, AC-2, AC-4)', () => {
  it('leaves out a photo of another item and a repeated photo id', async () => {
    const { kept: rows, eligible } = await kept(
      body({ photos: [photo(1), photo(2, OTHER_ITEM), photo(1), photo(3)] }),
    );
    expect(rows.map((r) => r.vmmsPhotoId)).toEqual([photoId(1), photoId(3)]);
    expect(eligible).toBe(2);
  });

  it('keeps the first 20 of 27 in body order', async () => {
    const photos = Array.from({ length: 27 }, (_, i) => photo(i));
    const { kept: rows, eligible } = await kept(body({ photos }));
    expect(rows).toHaveLength(20);
    expect(rows[19].vmmsPhotoId).toBe(photoId(19));
    expect(eligible).toBe(27);
  });

  it('ignores photos and inspection on a fuel anomaly, and fuel on an inspection', async () => {
    const fuel = { liters: 120, stationName: 'North station' };
    const inspection = { scheduleTitle: 'PMS' };
    const anomaly = await parse(
      body({ source: 'FUEL_ANOMALY', photos: [photo(1)], inspection, fuel }),
    );
    expect(keptPhotos(anomaly, storedReferral(anomaly).findings).kept).toEqual(
      [],
    );
    expect(storedDetails(anomaly)).toEqual({ fuel: storedFuel(fuel) });
    const normal = await parse(body({ inspection, fuel }));
    expect(storedDetails(normal)).toEqual(storedInspection(inspection));
  });
});

describe('the lenient readers (AC-5 to AC-7)', () => {
  it('trims and cuts text, and leaves out empty values', () => {
    const details = storedFindingDetails({
      mechanicNote: ` ${'a'.repeat(3000)} `,
      expectedResult: 'b'.repeat(600),
      partsUsed: 'c'.repeat(300),
      quantity: 'd'.repeat(30),
      measurement: { label: 'e'.repeat(200), unit: 'f'.repeat(50), value: 1 },
    });
    expect(details.mechanicNote).toHaveLength(2000);
    expect(details.expectedResult).toHaveLength(500);
    expect(details.partsUsed).toHaveLength(200);
    expect(details.quantity).toHaveLength(20);
    expect(details.measurement?.label).toHaveLength(100);
    expect(details.measurement?.unit).toHaveLength(30);
    expect(storedFindingDetails({ mechanicNote: '  ' })).toEqual({});
  });

  it('drops a measurement with no finite value, and keeps one with bad limits', () => {
    for (const value of ['abc', NaN, null, undefined, Infinity]) {
      expect(storedFindingDetails({ measurement: { value } })).toEqual({});
    }
    expect(
      storedFindingDetails({ measurement: { value: 2, min: 'x', max: 12 } })
        .measurement,
    ).toMatchObject({ value: 2, min: null, max: 12 });
  });

  it('turns a bad priority, garage, version or time into null', () => {
    expect(
      storedInspection({
        scheduleTitle: 'PMS',
        priority: 'URGENT',
        garageId: 'x',
        checklistVersion: 1.5,
        inspectedAt: 'yesterday',
      }),
    ).toMatchObject({
      priority: null,
      garageId: null,
      checklistVersion: null,
      inspectedAt: null,
    });
    expect(
      storedInspection({
        priority: 'HIGH',
        garageId: ITEM,
        checklistVersion: 4,
        inspectedAt: '2026-12-16T01:30:00Z',
      }),
    ).toMatchObject({
      priority: 'HIGH',
      garageId: ITEM,
      checklistVersion: 4,
      inspectedAt: '2026-12-16T01:30:00.000Z',
    });
  });

  it('answers null when nothing usable came', () => {
    expect(storedInspection({ priority: 'URGENT' })).toBeNull();
    expect(storedInspection([])).toBeNull();
    expect(storedFuel({ liters: '120', entryDate: '2026-02-30' })).toBeNull();
    expect(storedFuel({ entryDate: '2026-12-14' })).toMatchObject({
      entryDate: '2026-12-14',
      liters: null,
    });
  });
});

it('hashes the new fields, so a changed detail is another body (AC-3)', () => {
  const one = body({ inspection: { mechanicName: 'A' } });
  const two = body({ inspection: { mechanicName: 'B' } });
  expect(payloadHash(one)).not.toBe(payloadHash(two));
});
