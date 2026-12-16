import type { Prisma } from '@prisma/client';
import { linkReferralPhotos } from './referral-photo-link';

// covers: spec 0052 AC-21, AC-23 and AC-24 (Before always, no duplicate bytes, one audit row)

const at = new Date('2026-12-16T01:00:00Z');
const photo = (n: number, sha256 = `sha-${n}`) => ({
  id: `p${n}`,
  storageKey: `referrals/r1/p${n}/file.jpg`,
  thumbnailKey: `referrals/r1/p${n}/thumb.webp`,
  fileName: 'pads.jpg',
  mimeType: 'image/jpeg',
  sizeBytes: 10,
  width: 4,
  height: 3,
  sha256,
});

function setup(photos: ReturnType<typeof photo>[], onTicket: string[] = []) {
  const tx = {
    referralPhoto: { findMany: jest.fn().mockResolvedValue(photos) },
    attachment: {
      findMany: jest
        .fn()
        .mockResolvedValue(onTicket.map((sha256) => ({ sha256 }))),
      createMany: jest.fn().mockResolvedValue({}),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const link = () =>
    linkReferralPhotos(tx as unknown as Prisma.TransactionClient, {
      referralId: 'r1',
      ticketId: 't1',
      workOrder: 'WO-20261216-000123',
      at,
    });
  return { tx, link };
}

describe('linkReferralPhotos', () => {
  it('adds the copies to Before with their own keys, and writes one audit row as VMMS', async () => {
    const { tx, link } = setup([photo(1), photo(2)]);
    await expect(link()).resolves.toBe(2);
    const [[{ data }]] = tx.attachment.createMany.mock.calls as [
      [{ data: Record<string, unknown>[] }],
    ];
    expect(data[0]).toMatchObject({
      kind: 'VEHICLE_PHOTO',
      referralPhotoId: 'p1',
      storageKey: 'referrals/r1/p1/file.jpg',
      uploadedByName: 'VMMS',
    });
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining<Record<string, unknown>>({
        action: 'REFERRAL_PHOTOS_ADDED',
        actorRole: 'SYSTEM',
        actorName: 'VMMS',
        changes: [
          { field: 'photos', before: null, after: '2' },
          { field: 'referral', before: null, after: 'WO-20261216-000123' },
        ],
      }),
    });
  });

  it('leaves out bytes already on the ticket or twice in the referral', async () => {
    const { tx, link } = setup(
      [photo(1), photo(2, 'same'), photo(3, 'same')],
      ['sha-1'],
    );
    await expect(link()).resolves.toBe(1);
    const [[{ data }]] = tx.attachment.createMany.mock.calls as [
      [{ data: Record<string, unknown>[] }],
    ];
    expect(data.map((d) => d.referralPhotoId)).toEqual(['p2']);
  });

  it('writes nothing when there is nothing new', async () => {
    const { tx, link } = setup([photo(1)], ['sha-1']);
    await expect(link()).resolves.toBe(0);
    expect(tx.attachment.createMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });
});
