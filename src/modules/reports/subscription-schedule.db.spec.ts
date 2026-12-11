import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import type { PrismaService } from '../../shared/prisma.service';
import type { SettingsService } from '../../settings/settings.service';
import { ReportsService } from './reports.service';
import type { SavedReportsService } from './saved-reports.service';
import { SubscriptionsService } from './subscriptions.service';

// QA Dec 2026: a schedule's own days and send time, against PostgreSQL (migration
// 20261216000000_report_schedule_days)

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('Report schedule days and time against PostgreSQL', () => {
  let db: PrismaClient;
  let service: SubscriptionsService;
  const ME = '22222222-2222-4222-8222-222222222222';
  const ability = buildAbility(
    ME,
    new Set<PermissionKey>(['reports.view', 'ticket.view', 'ticket.view_all']),
  );
  // Saturday 5 December 2026, 08:00 Manila
  const now = new Date('2026-12-05T00:00:00Z');

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    const settings = { get: () => 7 } as unknown as SettingsService;
    const prisma = db as unknown as PrismaService;
    service = new SubscriptionsService(
      prisma,
      settings,
      new ReportsService(prisma, settings),
      {} as SavedReportsService,
    );
    await db.reportSubscription.deleteMany({ where: { userId: ME } });
  });

  afterAll(async () => {
    if (!db) return;
    await db.reportSubscription.deleteMany({ where: { userId: ME } });
    await db.$disconnect();
  });

  it('keeps an old style row on its defaults', async () => {
    const row = await db.reportSubscription.create({
      data: {
        userId: ME,
        reportKey: 'repair-tickets',
        filters: {},
        frequency: 'WEEKLY',
        nextRunAt: now,
      },
    });
    expect(row).toMatchObject({
      daysOfWeek: [],
      dayOfMonth: null,
      sendMinute: null,
    });
    await db.reportSubscription.delete({ where: { id: row.id } });
  });

  it('schedules weekly on Monday and Thursday at 17:30', async () => {
    const made = await service.create(
      {
        reportKey: 'repair-tickets',
        frequency: 'WEEKLY',
        days: [4, 1, 4],
        sendTime: '17:30',
      },
      ME,
      ability,
      now,
    );
    expect(made).toMatchObject({
      days: [1, 4],
      sendTime: '17:30',
      customTime: true,
      covers: 'Covers the days since the previous send',
      // Mon 7 Dec 17:30 Manila
      nextRunAt: '2026-12-07T09:30:00.000Z',
    });
  });

  it('moves to monthly on the last day, dropping the weekdays', async () => {
    const [row] = await db.reportSubscription.findMany({
      where: { userId: ME },
    });
    const updated = await service.update(
      row.id,
      { frequency: 'MONTHLY', monthDay: -1, sendTime: null },
      ME,
      ability,
      now,
    );
    expect(updated).toMatchObject({
      frequency: 'MONTHLY',
      days: [],
      monthDay: -1,
      sendTime: '07:00',
      customTime: false,
      // Thu 31 Dec 07:00 Manila
      nextRunAt: '2026-12-30T23:00:00.000Z',
    });
  });

  it('refuses days that do not fit the cadence', async () => {
    const [row] = await db.reportSubscription.findMany({
      where: { userId: ME },
    });
    await expect(
      service.update(row.id, { days: [1] }, ME, ability, now),
    ).rejects.toMatchObject({ response: { code: 'BAD_SCHEDULE' } });
  });

  it('holds the checks in the table itself', async () => {
    const bad = (data: object) =>
      db.reportSubscription.create({
        data: {
          userId: ME,
          reportKey: 'repair-tickets',
          filters: {},
          frequency: 'MONTHLY',
          nextRunAt: now,
          ...data,
        },
      });
    await expect(bad({ dayOfMonth: 29 })).rejects.toThrow();
    await expect(bad({ dayOfMonth: 0 })).rejects.toThrow();
    await expect(bad({ sendMinute: 1440 })).rejects.toThrow();
    await expect(bad({ daysOfWeek: [7] })).rejects.toThrow();
  });
});
