import { PrismaClient } from '@prisma/client';
import { BlobFileStore } from '../../src/modules/attachments/blob-file-store';
import { referralPhotoKeys } from '../../src/modules/attachments/file-store';
import { linkReferralPhotos } from '../../src/modules/attachments/referral-photo-link';
import { findingId, REFERRALS, seedId } from './integrations.seed';
import { loadPhotoLibrary } from './photo-library';
import { storageEnv } from './photos.seed';

/**
 * Spec 0052, AC-36: the photos of the seeded VMMS inspections, already copied, as the copier
 * leaves them: the blobs under `referrals/`, a COPIED row each, and on the ticket of an opened
 * referral through the same link the app uses. After `seedPhotos`, so a library photo already on
 * that ticket is not used twice. Fixed ids and no draws.
 */
export async function seedReferralPhotos(prisma: PrismaClient) {
  const store = new BlobFileStore(storageEnv());
  if (!store.configured) return;
  const library = new Map(
    (await loadPhotoLibrary()).map((photo) => [photo.file, photo]),
  );
  let written = 0;
  for (const spec of REFERRALS) {
    if (!spec.photos?.length) continue;
    const referral = await prisma.referral.findUnique({
      where: { id: seedId(spec.n) },
      include: {
        repairTicket: {
          select: {
            id: true,
            createdAt: true,
            attachments: { select: { sha256: true } },
          },
        },
      },
    });
    if (!referral) continue;
    const ticket = referral.repairTicket;
    const used = new Set(ticket?.attachments.map((a) => a.sha256));
    // A few seconds after the referral came in
    const copiedAt = new Date(+referral.receivedAt + 4_000);
    for (const [position, wanted] of spec.photos.entries()) {
      const photo = wanted.files
        .map((file) => library.get(file))
        .find((p) => p && !used.has(p.sha256));
      if (!photo) continue;
      used.add(photo.sha256);
      const number = (spec.n % 100) * 100 + position + 1;
      const id = seedId(60_000 + number);
      const keys = referralPhotoKeys(referral.id, id);
      const fileName = `inspection-${position + 1}.jpg`;
      await store.put({
        key: keys.storageKey,
        body: photo.display,
        contentType: 'image/jpeg',
        fileName,
      });
      await store.put({
        key: keys.thumbnailKey,
        body: photo.thumbnail,
        contentType: 'image/webp',
        fileName: fileName.replace(/\.jpg$/, '.webp'),
      });
      await prisma.referralPhoto.create({
        data: {
          id,
          referralId: referral.id,
          vmmsPhotoId: seedId(70_000 + number),
          checklistItemId: findingId(spec.n, wanted.finding + 1),
          checklistLabel: spec.findings[wanted.finding].label,
          fileName,
          position,
          state: 'COPIED',
          attempts: 1,
          firstAttemptAt: referral.receivedAt,
          nextAttemptAt: referral.receivedAt,
          lastStatusCode: 200,
          ...keys,
          mimeType: 'image/jpeg',
          sizeBytes: photo.display.length,
          width: photo.width,
          height: photo.height,
          sha256: photo.sha256,
          copiedAt,
          createdAt: referral.receivedAt,
        },
      });
      written++;
    }
    await prisma.referral.update({
      where: { id: referral.id },
      data: { photosSent: spec.photos.length },
    });
    if (ticket) {
      await linkReferralPhotos(prisma, {
        referralId: referral.id,
        ticketId: ticket.id,
        workOrder: referral.workOrderNumber!,
        // Just after the ticket's own create rows
        at: new Date(+ticket.createdAt + 10),
      });
    }
  }
  console.log(`  ${written} photos from VMMS inspections\n`);
}
