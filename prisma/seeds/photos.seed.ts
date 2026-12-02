import type { ConfigService } from '@nestjs/config';
import { Prisma, PrismaClient, RepairStatus } from '@prisma/client';
import { BlobFileStore } from '../../src/modules/attachments/blob-file-store';
import { attachmentKeys } from '../../src/modules/attachments/file-store';
import { KIND_RULES } from '../../src/modules/attachments/attachment-kinds';
import { envSchema, type Env } from '../../src/config/env';
import { attachmentAddedEvent } from '../../src/modules/vrms/audit-events';
import { seedActor } from './shared-ids';
import {
  loadPhotoLibrary,
  type LibraryPhoto,
  type PhotoGroup,
} from './photo-library';
import { between, chance, DAY, HOUR, int, shuffle, uuid } from './random';

// Spec 0032, AC-18: photos on the seeded tickets, from the library in seeds/photos/. Each one is
// written the way an upload stores it (the display JPEG and its WebP thumbnail at the keys
// attachmentKeys builds), then its attachments row and the ATTACHMENT_ADDED audit row the upload
// writes. AttachmentsService.upload is never called: it needs a signed in user and an open ticket.
// The same story makes the same attachment ids, so a reseed overwrites the same blobs; blobs a
// changed story no longer uses are orphans, which the nightly sweep removes after 24 hours.
//
// What a ticket gets follows the photo rules in force (a Before photo to start work, an After
// photo to send for verification, spec 0018):
// - Assigned: one Before photo; work starts once it's there.
// - In progress and On hold: a Before photo, and sometimes an After photo already.
// - For verification: a Before photo and one or two After photos.
// - Closed: started in the last RECENT_DAYS, both, as the rules ask; older, most have one or two
//   After photos (PROOF_SHARE) and some a Before photo (BEFORE_SHARE), from before the switches.
// - Sent back and fixed again: one more After photo, added after the return (AC-14 of spec 0018).
// - Open and Cancelled: none.
// The phone's time (takenAt) falls after work started, except TAKEN_EARLY recent tickets whose
// first After photo is an old shot from the phone's gallery, so the "taken before work" check has
// something to show; NO_EXIF of photos carry no time at all (sent through a chat app).

const RECENT_DAYS = 30;
const PROOF_SHARE = 0.85;
const BEFORE_SHARE = 0.3;
const IN_PROGRESS_AFTER = 0.4;
const TAKEN_EARLY = 2;
const NO_EXIF = 0.08;
const MINUTE = 60_000;

/** The library groups a ticket's repair can show; Cooling has few shots, so engine bays help. */
const POOLS: Record<string, PhotoGroup[]> = {
  Brakes: ['Brakes'],
  Engine: ['Engine'],
  Cooling: ['Cooling', 'Engine'],
  Electrical: ['Electrical'],
  Suspension: ['Suspension'],
  Transmission: ['Transmission'],
  General: ['General'],
};

type Ticket = {
  id: string;
  status: RepairStatus;
  createdAt: number;
  workStartedAt: number | null;
  closedAt: number | null;
  category: string;
  /** The first assigned mechanic, who takes the photos. */
  uploader: { authUserId: string; name: string; email: string | null } | null;
  assignedAt: number | null;
  /** Moves into For verification, and Return to mechanic (M6) moves, in order. */
  sentAt: number[];
  returnedAt: number[];
};

/** The storage settings only, from the same schema the app checks (spec 0010). */
export function storageEnv(): ConfigService<Env, true> {
  const env = envSchema
    .pick({
      STORAGE_CONNECTION_STRING: true,
      STORAGE_ACCOUNT_URL: true,
      STORAGE_CONTAINER: true,
      STORAGE_PUBLIC_URL: true,
    })
    .parse(process.env);
  return {
    get: (key: keyof typeof env) => env[key],
  } as unknown as ConfigService<Env, true>;
}

/** The uploader as the audit row names them, as the upload writes it from the token. */
function actorOf(m: NonNullable<Ticket['uploader']>) {
  const seeded = m.email ? seedActor(m.email) : null;
  return {
    actorUserId: m.authUserId,
    actorName: m.name,
    actorEmail: m.email,
    actorRole: seeded?.actorRole ?? 'MECHANIC',
  };
}

const MANILA = 8 * HOUR;

/**
 * A time between two moments that falls in shop hours (07:30 to 17:00 Manila, Monday to
 * Saturday, as the rest of the story), picked evenly over the shop time inside the span. A span
 * with no shop time in it (a few minutes after closing) gives its start.
 */
function within(from: number, to: number): number {
  // Always one draw, so a window with no shop time never shifts the draws after it (AC-7)
  const share = between(0, 1);
  if (to <= from) return from;
  const open: [number, number][] = [];
  let day = Math.floor((from + MANILA) / DAY) * DAY - MANILA;
  for (; day < to; day += DAY) {
    if (new Date(day + MANILA).getUTCDay() === 0) continue;
    const start = Math.max(from, day + 7.5 * HOUR);
    const end = Math.min(to, day + 17 * HOUR);
    if (end > start) open.push([start, end]);
  }
  const total = open.reduce((sum, [a, b]) => sum + (b - a), 0);
  if (!total) return from;
  let roll = share * total;
  for (const [a, b] of open) {
    if (roll <= b - a) return a + roll;
    roll -= b - a;
  }
  return open[open.length - 1][1];
}

/** Android names a camera shot by its local time: IMG_YYYYMMDD_HHMMSS.jpg. */
function phoneFileName(at: number): string {
  const d = new Date(at + 8 * HOUR).toISOString();
  return `IMG_${d.slice(0, 10).replace(/-/g, '')}_${d.slice(11, 19).replace(/:/g, '')}.jpg`;
}

async function loadTickets(prisma: PrismaClient): Promise<Ticket[]> {
  const rows = await prisma.repairTicket.findMany({
    select: {
      id: true,
      repairStatus: true,
      createdAt: true,
      workStartedAt: true,
      closedAt: true,
      issues: {
        select: { category: { select: { name: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 1,
      },
      assignments: {
        select: {
          assignedAt: true,
          mechanic: { select: { authUserId: true, name: true, email: true } },
        },
        orderBy: [{ assignedAt: 'asc' }, { mechanicId: 'asc' }],
        take: 1,
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const moves = await prisma.auditLog.findMany({
    where: { action: 'STATUS_CHANGE' },
    select: { repairTicketId: true, changes: true, createdAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const sent = new Map<string, number[]>();
  const returned = new Map<string, number[]>();
  for (const move of moves) {
    const change = (
      move.changes as { field: string; before?: unknown; after?: unknown }[]
    ).find((c) => c.field === 'repairStatus');
    if (!change || !move.repairTicketId) continue;
    const at = +move.createdAt;
    const push = (map: Map<string, number[]>) =>
      map.set(move.repairTicketId!, [
        ...(map.get(move.repairTicketId!) ?? []),
        at,
      ]);
    if (change.after === 'FOR_VERIFICATION') push(sent);
    if (change.before === 'FOR_VERIFICATION' && change.after === 'IN_PROGRESS')
      push(returned);
  }
  return rows.map((t) => ({
    id: t.id,
    status: t.repairStatus,
    createdAt: +t.createdAt,
    workStartedAt: t.workStartedAt ? +t.workStartedAt : null,
    closedAt: t.closedAt ? +t.closedAt : null,
    category: t.issues[0]?.category?.name ?? 'General',
    uploader: t.assignments[0]?.mechanic ?? null,
    assignedAt: t.assignments[0] ? +t.assignments[0].assignedAt : null,
    sentAt: sent.get(t.id) ?? [],
    returnedAt: returned.get(t.id) ?? [],
  }));
}

export async function seedPhotos(prisma: PrismaClient, now: number) {
  const store = new BlobFileStore(storageEnv());
  if (!store.configured) {
    console.log(
      'Skipping seed photos: no STORAGE_CONNECTION_STRING or STORAGE_ACCOUNT_URL (spec 0017)\n',
    );
    return;
  }
  console.log('Adding repair photos...');
  const library = await loadPhotoLibrary();
  const byGroup = new Map<PhotoGroup, LibraryPhoto[]>();
  for (const photo of library)
    byGroup.set(photo.group, [...(byGroup.get(photo.group) ?? []), photo]);
  const vehicles = byGroup.get('Vehicle') ?? [];
  const proofPool = (category: string) =>
    (POOLS[category] ?? ['General']).flatMap((g) => byGroup.get(g) ?? []);

  const tickets = await loadTickets(prisma);
  const recent = (t: Ticket) =>
    t.workStartedAt != null && now - t.workStartedAt < RECENT_DAYS * DAY;
  // The tickets whose first After photo is an old gallery shot: the newest recent closed ones
  const early = new Set(
    tickets
      .filter((t) => t.status === 'CLOSED' && recent(t) && t.uploader)
      .slice(-TAKEN_EARLY)
      .map((t) => t.id),
  );

  type Planned = {
    ticket: Ticket;
    kind: 'VEHICLE_PHOTO' | 'PROOF';
    photo: LibraryPhoto;
    takenAt: number | null;
    uploadedAt: number;
  };
  const planned: Planned[] = [];

  for (const t of tickets) {
    if (!t.uploader) continue;
    if (t.status === 'OPEN' || t.status === 'CANCELLED') continue;
    const used = new Set<string>();
    const fresh = (pool: LibraryPhoto[]) => {
      const photo = shuffle(pool).find((p) => !used.has(p.file));
      if (photo) used.add(photo.file);
      return photo;
    };
    const add = (
      kind: Planned['kind'],
      pool: LibraryPhoto[],
      from: number,
      to: number,
      uploadBy: number,
    ) => {
      const photo = fresh(pool);
      if (!photo) return;
      const takenAt = within(from, to);
      const uploadedAt = Math.min(
        takenAt + between(2, 25) * MINUTE,
        uploadBy - MINUTE,
        now - MINUTE,
      );
      planned.push({
        ticket: t,
        kind,
        photo,
        takenAt: chance(NO_EXIF) ? null : takenAt,
        uploadedAt: Math.max(uploadedAt, takenAt),
      });
    };

    const assignAt = t.assignedAt ?? t.createdAt;
    const start = t.workStartedAt;
    const firstSent = t.sentAt[0] ?? t.closedAt ?? now;
    const wantsBefore =
      t.status !== 'CLOSED' || recent(t) || chance(BEFORE_SHARE);
    const wantsProof =
      t.status === 'FOR_VERIFICATION' ||
      (t.status === 'CLOSED' && (recent(t) || chance(PROOF_SHARE))) ||
      ((t.status === 'IN_PROGRESS' || t.status === 'ON_HOLD') &&
        chance(IN_PROGRESS_AFTER));

    // Before: the truck as it came in, after assignment and before work started
    if (wantsBefore) {
      const end = start ?? now;
      add('VEHICLE_PHOTO', vehicles, assignAt, end - 10 * MINUTE, end);
    }
    if (!wantsProof || start == null) continue;

    // After: the finished repair, before the first send for verification
    const pool = proofPool(t.category);
    const proofs =
      t.status === 'IN_PROGRESS' || t.status === 'ON_HOLD' ? 1 : int(1, 2);
    const workEnd =
      t.status === 'IN_PROGRESS' || t.status === 'ON_HOLD' ? now : firstSent;
    for (let i = 0; i < proofs; i++)
      add('PROOF', pool, start + 30 * MINUTE, workEnd - 10 * MINUTE, workEnd);

    // Sent back: the fix again, photographed after the return and before the next send
    const back = t.returnedAt[0];
    if (back != null) {
      const next = t.sentAt.find((s) => s > back) ?? t.closedAt ?? now;
      add('PROOF', pool, back + 20 * MINUTE, next - 10 * MINUTE, next);
    }

    // AC-18: the gallery shot taken days before work started
    if (early.has(t.id)) {
      const first = planned.find((p) => p.ticket === t && p.kind === 'PROOF');
      if (first) first.takenAt = within(start - 3 * DAY, start - DAY);
    }
  }

  // Blobs first, then the rows (spec 0017: a row never points at nothing)
  const attachments: Prisma.AttachmentCreateManyInput[] = [];
  const audits: Prisma.AuditLogCreateManyInput[] = [];
  let written = 0;
  for (const p of planned) {
    const id = uuid();
    const keys = attachmentKeys(p.ticket.id, id, 'jpg', true);
    const fileName = phoneFileName(p.takenAt ?? p.uploadedAt);
    await store.put({
      key: keys.storageKey,
      body: p.photo.display,
      contentType: 'image/jpeg',
      fileName,
    });
    await store.put({
      key: keys.thumbnailKey!,
      body: p.photo.thumbnail,
      contentType: 'image/webp',
      fileName: fileName.replace(/\.jpg$/, '.webp'),
    });
    written++;
    const uploadedAt = new Date(p.uploadedAt);
    attachments.push({
      id,
      repairTicketId: p.ticket.id,
      kind: p.kind,
      storageKey: keys.storageKey,
      thumbnailKey: keys.thumbnailKey,
      fileName,
      mimeType: 'image/jpeg',
      sizeBytes: p.photo.display.length,
      width: p.photo.width,
      height: p.photo.height,
      sha256: p.photo.sha256,
      takenAt: p.takenAt != null ? new Date(p.takenAt) : null,
      uploadedByUserId: p.ticket.uploader!.authUserId,
      uploadedByName: p.ticket.uploader!.name,
      createdAt: uploadedAt,
    });
    const event = attachmentAddedEvent({
      id,
      kind: p.kind,
      kindLabel: KIND_RULES[p.kind].label,
      fileName,
    });
    audits.push({
      id: uuid(),
      repairTicketId: p.ticket.id,
      ...actorOf(p.ticket.uploader!),
      action: event.action,
      changes: event.changes,
      note: event.note,
      createdAt: uploadedAt,
    });
  }
  await prisma.attachment.createMany({ data: attachments });
  await prisma.auditLog.createMany({ data: audits });

  const before = attachments.filter((a) => a.kind === 'VEHICLE_PHOTO').length;
  const withPhotos = new Set(attachments.map((a) => a.repairTicketId)).size;
  console.log(
    `  ${written} photos on ${withPhotos} tickets: ${before} Before, ${written - before} After ` +
      `(${early.size} taken before work on purpose)\n`,
  );
}
