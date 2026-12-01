import type { PrismaService } from '../../shared/prisma.service';
import { FakeSettings } from '../../settings/settings.fake';
import { NotificationRetentionJob } from './notification-retention.job';

// covers: spec 0031 AC-28 (read, unread and email only ages, from the settings)

const now = new Date('2026-11-29T19:45:00.000Z');
const daysBefore = (days: number) =>
  new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

describe('NotificationRetentionJob (AC-28)', () => {
  it('deletes read, unread and email only rows each by its own age', async () => {
    const deleteMany = jest.fn().mockResolvedValue({ count: 4 });
    const job = new NotificationRetentionJob(
      {
        notification: { deleteMany },
        pushSend: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        pushDevice: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      } as unknown as PrismaService,
      new FakeSettings(),
    );
    await expect(job.run(now)).resolves.toBe(4);
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            inApp: true,
            readAt: { not: null },
            createdAt: { lt: daysBefore(90) },
          },
          { inApp: true, readAt: null, createdAt: { lt: daysBefore(180) } },
          { inApp: false, createdAt: { lt: daysBefore(7) } },
        ],
      },
    });
  });

  it('reads the ages from Settings, and keeps 7 days for email only rows', async () => {
    const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    const job = new NotificationRetentionJob(
      {
        notification: { deleteMany },
        pushSend: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        pushDevice: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      } as unknown as PrismaService,
      new FakeSettings({
        'notifications.read_retention_days': 30,
        'notifications.unread_retention_days': 60,
      }),
    );
    await job.run(now);
    const where = (
      deleteMany.mock.calls[0] as [{ where: { OR: unknown[] } }]
    )[0].where;
    expect(where.OR).toEqual([
      expect.objectContaining({ createdAt: { lt: daysBefore(30) } }),
      expect.objectContaining({ createdAt: { lt: daysBefore(60) } }),
      expect.objectContaining({ createdAt: { lt: daysBefore(7) } }),
    ]);
  });

  it('never throws when the delete fails', async () => {
    const job = new NotificationRetentionJob(
      {
        notification: {
          deleteMany: jest.fn().mockRejectedValue(new Error('db down')),
        },
      } as unknown as PrismaService,
      new FakeSettings(),
    );
    await expect(job.run(now)).resolves.toBe(0);
  });

  // covers: spec 0035 (push sends after 7 days, phones disabled for 30 days)
  it('deletes week old push sends and phones disabled for a month', async () => {
    const sends = jest.fn().mockResolvedValue({ count: 3 });
    const devices = jest.fn().mockResolvedValue({ count: 1 });
    const job = new NotificationRetentionJob(
      {
        notification: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        pushSend: { deleteMany: sends },
        pushDevice: { deleteMany: devices },
      } as unknown as PrismaService,
      new FakeSettings(),
    );
    await job.run(now);
    expect(sends).toHaveBeenCalledWith({
      where: { createdAt: { lt: daysBefore(7) } },
    });
    expect(devices).toHaveBeenCalledWith({
      where: { disabledAt: { lt: daysBefore(30) } },
    });
  });
});
