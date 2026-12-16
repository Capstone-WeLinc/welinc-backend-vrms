import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, RepairStatus } from '@prisma/client';
import type { PrismaService } from '../../../shared/prisma.service';
import { linkReferralPhotos } from '../../attachments/referral-photo-link';
import { type ClaimedPhoto, ReferralPhotoStore } from './referral-photo-store';
import { photoNextState } from './referral-photo-rule';

// covers: spec 0052 AC-11 (one claimer per photo), AC-21 to AC-23 (linked in the transaction, the
// late one by the copier, never twice) against PostgreSQL. Runs when AI_JOBS_DB_URL points at a
// migrated database.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('Referral photos against PostgreSQL (spec 0052)', () => {
  let db: PrismaClient;
  let store: ReferralPhotoStore;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const START = new Date('2026-12-16T01:00:00Z');
  const later = (ms: number) => new Date(START.getTime() + ms);
  let garageId: string;
  let vehicleId: string;
  let ticketId: string;
  const referrals: string[] = [];

  const bytes = (n: number) => String(n).repeat(64).slice(0, 64);
  const stored = (row: ClaimedPhoto, sha: string) => ({
    storageKey: `referrals/${row.referralId}/${row.id}/file.jpg`,
    thumbnailKey: `referrals/${row.referralId}/${row.id}/thumb.webp`,
    fileName: 'pads.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 10,
    width: 4,
    height: 3,
    sha256: sha,
  });

  async function referral(photos: number): Promise<string> {
    const id = randomUUID();
    referrals.push(id);
    await db.referral.create({
      data: {
        id,
        vehicleId,
        vmmsVehicleId: randomUUID(),
        vehiclePlate: `P${tag}`,
        maintenanceScheduleId: randomUUID(),
        workOrderNumber: `WO-${tag}`,
        odometerReading: 1000,
        findings: [],
        payloadHash: 'x'.repeat(64),
        photos: {
          create: Array.from({ length: photos }, (_, position) => ({
            id: randomUUID(),
            vmmsPhotoId: randomUUID(),
            checklistItemId: randomUUID(),
            checklistLabel: 'Brake pads',
            fileName: 'pads.png',
            position,
            nextAttemptAt: START,
          })),
        },
      },
    });
    return id;
  }

  const onTicket = () =>
    db.attachment.findMany({
      where: { repairTicketId: ticketId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
    });

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    store = new ReferralPhotoStore(db as unknown as PrismaService);
    garageId = (await db.garage.create({ data: { name: `RP ${tag}` } })).id;
    vehicleId = (
      await db.vehicle.create({
        data: {
          plateNumber: `RP${tag}`,
          make: 'Isuzu',
          model: 'Elf',
          garageId,
        },
      })
    ).id;
    ticketId = (
      await db.repairTicket.create({
        data: {
          repairNumber: `REP-${tag}`,
          vehicleId,
          garageId,
          // AC-22: a finished ticket still gets them
          repairStatus: RepairStatus.CLOSED,
          odometer: 1000,
        },
      })
    ).id;
  });

  afterAll(async () => {
    await db.attachment.deleteMany({ where: { repairTicketId: ticketId } });
    await db.referralPhoto.deleteMany({
      where: { referralId: { in: referrals } },
    });
    await db.referral.deleteMany({ where: { id: { in: referrals } } });
    // The ticket, truck and garage stay: the ticket's audit rows can't be deleted
    await db.$disconnect();
  });

  it('gives one photo to one of two claimers, and back after the lease', async () => {
    const id = await referral(1);
    const claims = await Promise.all([
      store.claim(START, id),
      store.claim(START, id),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await store.claim(later(60_000), id)).toBeNull();
    const again = await store.claim(later(120_000), id);
    expect(again).toMatchObject({ attempts: 2, firstAttemptAt: START });
  });

  it('keeps a failed try waiting 30 s, and ignores an older try', async () => {
    const id = await referral(1);
    const row = (await store.claim(START, id))!;
    const update = photoNextState(
      { kind: 'answer', status: 503, error: null },
      row,
      START,
    );
    await store.settle({ ...row, attempts: 0 }, { ...update, state: 'FAILED' });
    await store.settle(row, update);
    const saved = await db.referralPhoto.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(saved).toMatchObject({
      state: 'PENDING',
      lastStatusCode: 503,
      nextAttemptAt: later(30_000),
      leaseUntil: null,
    });
  });

  it('links the copied photos with the ticket, the late one from the copier, none twice', async () => {
    const id = await referral(4);
    const rows: ClaimedPhoto[] = [];
    for (let i = 0; i < 4; i++) rows.push((await store.claim(START, id))!);
    // Copied before anyone decided: nothing to link yet
    await store.copied(rows[0], stored(rows[0], bytes(1)), START);
    await store.copied(rows[1], stored(rows[1], bytes(2)), START);
    expect(await onTicket()).toHaveLength(0);

    await db.$transaction(async (tx) => {
      await tx.referral.update({
        where: { id },
        data: { status: 'ADDED_TO_TICKET', repairTicketId: ticketId },
      });
      const input = {
        referralId: id,
        ticketId,
        workOrder: `WO-${tag}`,
        at: later(1000),
      };
      expect(await linkReferralPhotos(tx, input)).toBe(2);
      expect(await linkReferralPhotos(tx, input)).toBe(0);
    });
    await store.copied(rows[2], stored(rows[2], bytes(3)), later(2000));
    // The same bytes as a photo already there: copied, not linked
    await store.copied(rows[3], stored(rows[3], bytes(3)), later(3000));

    const live = await onTicket();
    expect(live.map((a) => a.referralPhotoId).sort()).toEqual(
      rows
        .slice(0, 3)
        .map((r) => r.id)
        .sort(),
    );
    expect(live.every((a) => a.kind === 'VEHICLE_PHOTO')).toBe(true);
    expect(
      await db.auditLog.count({
        where: { repairTicketId: ticketId, action: 'REFERRAL_PHOTOS_ADDED' },
      }),
    ).toBe(2);
    expect(
      await db.referralPhoto.count({
        where: { referralId: id, state: 'COPIED' },
      }),
    ).toBe(4);

    // A removed one never comes back
    await db.attachment.update({
      where: { referralPhotoId: rows[0].id },
      data: { deletedAt: later(4000) },
    });
    await db.$transaction((tx) =>
      linkReferralPhotos(tx, {
        referralId: id,
        ticketId,
        workOrder: `WO-${tag}`,
        at: later(5000),
        photoId: rows[0].id,
      }),
    );
    expect(await onTicket()).toHaveLength(2);
  });
});
