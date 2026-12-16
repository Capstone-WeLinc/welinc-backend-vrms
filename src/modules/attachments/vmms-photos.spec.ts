import sharp from 'sharp';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { AuthUser } from '../../auth/account-check';
import type { PermissionKey } from '../../auth/permissions/catalog';
import type { SettingsService } from '../../settings/settings.service';
import type { PrismaService } from '../../shared/prisma.service';
import { AttachmentsService, UnusablePhotoError } from './attachments.service';
import type { FileStore } from './file-store';

// covers: spec 0052 AC-10 (the rebuild), AC-25 and AC-27 to AC-29, AC-32 (photos from the VMMS
// inspection on a ticket)

const TICKET = 'aaaaaaaa-0000-4000-8000-000000000001';
const REASON = 'Shows another truck';
const user: AuthUser = {
  sub: 'me',
  email: 'me@welinc.com',
  name: 'Ana Admin',
  system: 'VRMS',
  roles: [],
};
const VIEW: PermissionKey[] = ['ticket.view', 'ticket.view_all'];
const REMOVE_ANY: PermissionKey[] = [
  ...VIEW,
  'ticket.files.add',
  'ticket.files.remove_any',
];
const ADMIN: PermissionKey[] = [...VIEW, 'ticket.files.remove_vmms'];

const photo = {
  id: 'f1',
  repairTicketId: TICKET,
  kind: 'VEHICLE_PHOTO',
  storageKey: 'referrals/r1/p1/file.jpg',
  thumbnailKey: null,
  fileName: 'pads.jpg',
  mimeType: 'image/jpeg',
  uploadedByUserId: 'me',
  uploadedByName: 'VMMS',
  // After work started: the copy came late
  createdAt: new Date('2026-12-16T05:00:00Z'),
  deletedAt: null,
  takenAt: null,
  referralPhotoId: 'p1',
  referralPhoto: {
    checklistLabel: 'Brake pads',
    referral: { workOrderNumber: 'WO-1' },
  },
};

function setup(state: { status?: string; unlocked?: boolean } = {}) {
  const status = state.status ?? 'IN_PROGRESS';
  const unlocked = state.unlocked ?? false;
  const started = new Date('2026-12-16T01:00:00Z');
  const puts: string[] = [];
  const store = {
    configured: true,
    put: jest.fn((f: { key: string }) => {
      puts.push(f.key);
      return Promise.resolve();
    }),
    readUrl: jest.fn((key: string) => Promise.resolve(`https://blob/${key}`)),
  };
  const audits: { data: Record<string, unknown> }[] = [];
  const count = jest.fn().mockResolvedValue(0);
  const db = {
    $queryRaw: jest.fn().mockResolvedValue([
      {
        id: TICKET,
        repair_status: status,
        work_started_at: started,
        is_unlocked: unlocked,
        unlock_reason: 'Wrong costs',
      },
    ]),
    attachment: {
      findFirst: jest.fn().mockResolvedValue(photo),
      findUnique: jest.fn().mockResolvedValue(photo),
      findMany: jest.fn().mockResolvedValue([photo]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count,
    },
    auditLog: {
      create: jest.fn((row: { data: Record<string, unknown> }) => {
        audits.push(row);
        return Promise.resolve({});
      }),
      findFirst: jest.fn().mockResolvedValue({ createdAt: started }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    repairTicket: {
      findFirst: jest.fn().mockResolvedValue({
        id: TICKET,
        garageId: 'g1',
        repairStatus: status,
        isUnlocked: unlocked,
        workStartedAt: started,
      }),
      count: jest.fn().mockResolvedValue(1),
    },
  };
  const service = new AttachmentsService(
    {
      ...db,
      $transaction: (cb: (tx: typeof db) => Promise<unknown>) => cb(db),
    } as unknown as PrismaService,
    store as unknown as FileStore,
    {
      get: (key: string) =>
        key === 'tickets.protect_before_photos' ? true : 1,
    } as unknown as SettingsService,
  );
  const remove = (keys: PermissionKey[], reason?: string) =>
    service.remove(
      TICKET,
      'f1',
      user,
      buildAbility('me', new Set(keys)),
      reason,
    );
  return { service, remove, db, audits, puts, count };
}

const refusal = (status: number, code: string) => ({
  status,
  response: expect.objectContaining({ code }) as unknown,
});

describe('removing a photo from the VMMS inspection (AC-28, AC-29)', () => {
  it('refuses the uploader rule and remove_any without its own key', async () => {
    const { remove, db } = setup();
    for (const keys of [REMOVE_ANY, [...VIEW, 'ticket.files.add'] as const]) {
      await expect(remove([...keys], REASON)).rejects.toMatchObject(
        refusal(403, 'FILE_FROM_VMMS'),
      );
    }
    expect(db.attachment.updateMany).not.toHaveBeenCalled();
  });

  it('needs a reason of 5 to 500 characters, on an open ticket too', async () => {
    const { remove } = setup();
    for (const reason of [undefined, ' abcd ', 'x'.repeat(501)]) {
      await expect(remove(ADMIN, reason)).rejects.toMatchObject(
        refusal(400, 'REASON_REQUIRED'),
      );
    }
  });

  it('removes it with the reason as the note, on an open and on an unlocked ticket', async () => {
    for (const state of [{}, { status: 'CLOSED', unlocked: true }]) {
      const { remove, audits, db } = setup(state);
      await remove(ADMIN, ` ${REASON} `);
      expect(db.attachment.updateMany).toHaveBeenCalledTimes(1);
      expect(audits[0].data).toMatchObject({
        action: 'ATTACHMENT_REMOVED',
        note: REASON,
      });
    }
  });

  it('refuses a locked Closed ticket', async () => {
    const { remove } = setup({ status: 'CLOSED' });
    await expect(remove(ADMIN, REASON)).rejects.toMatchObject(
      refusal(409, 'TICKET_FINISHED'),
    );
  });
});

it('never moves one, whatever the caller may do (AC-27)', async () => {
  const { service } = setup();
  const all = buildAbility('me', new Set([...REMOVE_ANY, ...ADMIN]));
  await expect(
    service.move(TICKET, 'f1', 'PROOF', user, all),
  ).rejects.toMatchObject(refusal(409, 'FILE_FROM_VMMS'));
});

describe('the file list (AC-25, AC-28, AC-32)', () => {
  const list = (keys: PermissionKey[], state = {}) => {
    const s = setup(state);
    return s.service
      .list(TICKET, user, buildAbility('me', new Set(keys)))
      .then(({ items }) => ({ item: items[0], count: s.count }));
  };

  it('says where the photo came from, and offers its remove to the key holder only', async () => {
    const { item, count } = await list(ADMIN);
    expect(item).toMatchObject({
      fromVmms: { workOrderNumber: 'WO-1', checklistLabel: 'Brake pads' },
      canRemove: true,
      canMove: false,
      addedAfterWorkStarted: false,
    });
    expect(count).toHaveBeenCalledWith({
      where: expect.objectContaining({ referralPhotoId: null }) as unknown,
    });
    expect((await list(REMOVE_ANY)).item.canRemove).toBe(false);
    expect((await list(ADMIN, { status: 'CLOSED' })).item.canRemove).toBe(
      false,
    );
  });
});

describe('storeReferralPhoto (AC-10)', () => {
  const input = (bytes: Buffer) => ({
    referralId: 'r1',
    photoId: 'p1',
    fileName: 'pads.png',
    bytes,
  });

  it('rebuilds the photo to a JPEG and a WebP thumbnail under the referral', async () => {
    const { service, puts } = setup();
    const bytes = await sharp({
      create: { width: 40, height: 30, channels: 3, background: '#3366cc' },
    })
      .png()
      .toBuffer();
    await expect(service.storeReferralPhoto(input(bytes))).resolves.toEqual(
      expect.objectContaining({
        storageKey: 'referrals/r1/p1/file.jpg',
        thumbnailKey: 'referrals/r1/p1/thumb.webp',
        fileName: 'pads.jpg',
        mimeType: 'image/jpeg',
        width: 40,
        height: 30,
      }),
    );
    expect(puts).toEqual([
      'referrals/r1/p1/file.jpg',
      'referrals/r1/p1/thumb.webp',
    ]);
  });

  it('refuses a PDF, a broken image and a file over the limit, and stores nothing', async () => {
    const { service, puts } = setup();
    for (const bytes of [
      Buffer.from('%PDF-1.7'),
      Buffer.from([0xff, 0xd8, 0xff, 0x00]),
      Buffer.alloc(1024 * 1024 + 1),
    ]) {
      await expect(service.storeReferralPhoto(input(bytes))).rejects.toThrow(
        UnusablePhotoError,
      );
    }
    expect(puts).toEqual([]);
  });
});
