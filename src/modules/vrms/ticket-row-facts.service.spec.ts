import type { PrismaService } from '../../shared/prisma.service';
import { FakeSettings } from '../../settings/settings.fake';
import { AttachmentsService } from '../attachments/attachments.service';
import type { FileStore } from '../attachments/file-store';
import { TicketRowFactsService } from './ticket-row-facts.service';

// Spec 0035, AC-36

const move = (repairTicketId: string, before: string, after: string) => ({
  repairTicketId,
  changes: [{ field: 'repairStatus', before, after }],
});
const photo = (repairTicketId: string, name: string, thumb = true) => ({
  repairTicketId,
  fileName: `${name}.jpg`,
  thumbnailKey: thumb ? `thumb/${name}` : null,
});

function setup(
  logs: unknown[] = [],
  photos: unknown[] = [],
  readUrl = jest.fn((key: string) => Promise.resolve(`signed:${key}`)),
) {
  const prisma = {
    auditLog: { findMany: jest.fn().mockResolvedValue(logs) },
    attachment: { findMany: jest.fn().mockResolvedValue(photos) },
  };
  const service = new TicketRowFactsService(
    prisma as unknown as PrismaService,
    new AttachmentsService(
      prisma as unknown as PrismaService,
      { readUrl } as unknown as FileStore,
      new FakeSettings(),
    ),
  );
  return { prisma, service, readUrl };
}

describe('TicketRowFactsService', () => {
  it('counts each return from For verification, never a hold move or a send', async () => {
    const { prisma, service } = setup([
      move('a', 'FOR_VERIFICATION', 'IN_PROGRESS'),
      move('a', 'IN_PROGRESS', 'ON_HOLD'),
      move('a', 'ON_HOLD', 'IN_PROGRESS'),
      move('a', 'IN_PROGRESS', 'FOR_VERIFICATION'),
      move('a', 'FOR_VERIFICATION', 'IN_PROGRESS'),
    ]);
    const [a, b] = await service.add([
      { id: 'a', status: 'IN_PROGRESS' },
      { id: 'b', status: 'OPEN' },
    ]);
    expect(a.sendBackCount).toBe(2);
    expect(b.sendBackCount).toBe(0);
    // Overrides are never a send back
    expect(prisma.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          repairTicketId: { in: ['a', 'b'] },
          action: 'STATUS_CHANGE',
        },
      }),
    );
  });

  it('gives For verification rows the photo count and the newest thumbnail only', async () => {
    const { prisma, service, readUrl } = setup(
      [],
      // Newest first, as the query orders them
      [photo('a', 'new'), photo('a', 'old')],
    );
    const [a, none, other] = await service.add([
      { id: 'a', status: 'FOR_VERIFICATION' },
      { id: 'n', status: 'FOR_VERIFICATION' },
      { id: 'o', status: 'IN_PROGRESS' },
    ]);
    expect(a).toMatchObject({
      afterPhotoCount: 2,
      afterPhotoThumbUrl: 'signed:thumb/new',
    });
    expect(none).toMatchObject({
      afterPhotoCount: 0,
      afterPhotoThumbUrl: null,
    });
    expect(other).toMatchObject({
      afterPhotoCount: null,
      afterPhotoThumbUrl: null,
    });
    expect(readUrl).toHaveBeenCalledTimes(1);
    expect(prisma.attachment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          repairTicketId: { in: ['a', 'n'] },
          kind: 'PROOF',
          deletedAt: null,
          purgedAt: null,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    );
  });

  it('answers a null link with no thumbnail or no file storage', async () => {
    const down = jest.fn(() => Promise.reject(new Error('down')));
    const { service } = setup(
      [],
      [photo('a', 'x'), photo('b', 'y', false)],
      down,
    );
    const rows = await service.add([
      { id: 'a', status: 'FOR_VERIFICATION' },
      { id: 'b', status: 'FOR_VERIFICATION' },
    ]);
    expect(rows.map((r) => [r.afterPhotoCount, r.afterPhotoThumbUrl])).toEqual([
      [1, null],
      [1, null],
    ]);
  });

  it('reads once each however many rows there are, and not at all for none', async () => {
    const { prisma, service } = setup();
    await service.add([]);
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
    await service.add(
      Array.from({ length: 50 }, (_, i) => ({
        id: String(i),
        status: 'FOR_VERIFICATION',
      })),
    );
    expect(prisma.auditLog.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.attachment.findMany).toHaveBeenCalledTimes(1);
  });
});
