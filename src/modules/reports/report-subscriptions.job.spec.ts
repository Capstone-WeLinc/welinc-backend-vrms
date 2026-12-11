import type { ReportSubscription } from '@prisma/client';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import type { PermissionsService } from '../../auth/permissions/permissions.service';
import type { SettingsService } from '../../settings/settings.service';
import type { PrismaService } from '../../shared/prisma.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { GarageAccess } from '../../auth/permissions/garage-access.service';
import { countRows } from './report-query';
import { ReportSubscriptionsJob } from './report-subscriptions.job';
import { findReport } from './report-registry';

// covers: spec 0041 AC-37 to AC-39

jest.mock('./report-query', () => ({ countRows: jest.fn() }));

const ME = '11111111-1111-4111-8111-111111111111';
// Saturday 5 December 2026, 07:30 Manila
const NOW = new Date('2026-12-04T23:30:00Z');

const subscription = (
  over: Partial<ReportSubscription> = {},
): ReportSubscription => ({
  id: 's1',
  userId: ME,
  reportKey: 'overdue-tickets',
  savedReportId: null,
  filters: {},
  frequency: 'DAILY',
  skipWhenEmpty: false,
  daysOfWeek: [],
  dayOfMonth: null,
  sendMinute: null,
  nextRunAt: new Date('2026-12-04T23:00:00Z'),
  lastSentAt: null,
  lastPeriodFrom: null,
  lastPeriodTo: null,
  pausedAt: null,
  pausedReason: null,
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

function setup(
  row: ReportSubscription,
  {
    keys = ['reports.view'] as PermissionKey[],
    isActive = true,
    rows = 4,
  } = {},
) {
  const def = findReport('overdue-tickets')!;
  jest.spyOn(def, 'summarize').mockResolvedValue({ [def.summary[0].id]: rows });
  jest.mocked(countRows).mockResolvedValue(rows);

  const updates: Record<string, unknown>[] = [];
  const audits: { action: string }[] = [];
  const sentTypes: string[] = [];
  const notify = (...[, , events]: [unknown, unknown, { type: string }[]]) => {
    sentTypes.push(...events.map((e) => e.type));
    return Promise.resolve({});
  };
  let claims = 0;
  const tx = {
    $queryRaw: jest.fn(() =>
      Promise.resolve(claims++ === 0 ? [{ id: row.id }] : []),
    ),
    reportSubscription: {
      findUnique: () => Promise.resolve(row),
      update: ({ data }: { data: Record<string, unknown> }) => {
        updates.push(data);
        return Promise.resolve(row);
      },
    },
    savedReport: { findUnique: () => Promise.resolve(null) },
    vrmsPerson: {
      findUnique: () =>
        Promise.resolve({ isActive, deleted: false, roles: ['ADMIN'] }),
    },
    auditLog: {
      create: ({ data }: { data: { action: string } }) => {
        audits.push(data);
        return Promise.resolve(data);
      },
    },
  };
  const job = new ReportSubscriptionsJob(
    {
      $transaction: (run: (t: typeof tx) => unknown) => run(tx),
    } as unknown as PrismaService,
    {
      get: (key: string) => (key === 'reports.subscription_hour' ? 7 : 24),
    } as unknown as SettingsService,
    {
      ensureFresh: () => Promise.resolve(),
      keysOfUser: () => new Set(keys),
      abilityFor: (_user: unknown, garages: readonly string[] | null) =>
        buildAbility(ME, new Set(keys), garages),
    } as unknown as PermissionsService,
    { notify } as unknown as NotificationsService,
    { forPerson: () => Promise.resolve(null) } as unknown as GarageAccess,
  );
  const types = () => sentTypes;
  return { job, updates, audits, types };
}

describe('ReportSubscriptionsJob (spec 0041)', () => {
  it('sends one notice and one REPORT_SENT row, and moves the next run', async () => {
    const { job, updates, audits, types } = setup(subscription());
    await expect(job.run(NOW)).resolves.toBe(1);
    expect(types()).toEqual(['report.ready']);
    expect(audits.map((a) => a.action)).toEqual(['REPORT_SENT']);
    expect(updates[0].nextRunAt).toEqual(new Date('2026-12-05T23:00:00Z'));
  });

  it('does not send a period twice (AC-39)', async () => {
    const { job, types } = setup(
      subscription({
        lastPeriodFrom: new Date('2026-12-04T16:00:00Z'),
        lastPeriodTo: new Date('2026-12-05T16:00:00Z'),
      }),
    );
    await expect(job.run(NOW)).resolves.toBe(0);
    expect(types()).toEqual([]);
  });

  it('pauses once when access is lost (AC-38)', async () => {
    const first = setup(subscription(), { keys: [] });
    await first.job.run(NOW);
    expect(first.types()).toEqual(['report.subscription_paused']);
    expect(first.updates[0]).toMatchObject({ pausedReason: 'NO_ACCESS' });

    const again = setup(subscription({ pausedAt: NOW }), { keys: [] });
    await again.job.run(NOW);
    expect(again.types()).toEqual([]);
  });

  it('pauses a deactivated person without a notice', async () => {
    const { job, updates, types } = setup(subscription(), { isActive: false });
    await job.run(NOW);
    expect(updates[0]).toMatchObject({ pausedReason: 'DEACTIVATED' });
    expect(types()).toEqual([]);
  });

  it('resumes by itself once access is back', async () => {
    const { job, updates, types } = setup(
      subscription({ pausedAt: NOW, pausedReason: 'NO_ACCESS' }),
    );
    await job.run(NOW);
    expect(types()).toEqual(['report.ready']);
    expect(updates[0]).toMatchObject({ pausedAt: null, pausedReason: null });
  });

  it('skips an empty report only when asked to (AC-37)', async () => {
    const skip = setup(subscription({ skipWhenEmpty: true }), { rows: 0 });
    await expect(skip.job.run(NOW)).resolves.toBe(0);
    expect(skip.types()).toEqual([]);

    const send = setup(subscription(), { rows: 0 });
    await expect(send.job.run(NOW)).resolves.toBe(1);
  });
});
