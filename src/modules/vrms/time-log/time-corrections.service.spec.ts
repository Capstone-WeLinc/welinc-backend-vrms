import { PrismaService } from '../../../shared/prisma.service';
import { FakeSettings } from '../../../settings/settings.fake';
import type { AuthUser } from '../../../auth/account-check';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import { TimeCorrectionsService } from './time-corrections.service';
import { fakeTimeEntries } from './time-entries.fake';

// covers: spec 0039 AC-27 to AC-29

const at = (time: string) => new Date(`2026-12-08T${time}:00+08:00`);
const iso = (time: string) => at(time).toISOString();
const chief = {
  sub: 'user-chief',
  email: 'chief@welinc.com',
  name: 'Ramon',
  roles: [],
} as unknown as AuthUser;
const people = {
  m1: { name: 'Ana', authUserId: 'user-ana' },
  mc: { name: 'Ramon', authUserId: chief.sub },
};
const ability = buildAbility(
  chief.sub,
  new Set(['ticket.view_all', 'ticket.time.manage']),
);
const reason = 'Forgot to pause at lunch';

function setup(status = 'IN_PROGRESS', isUnlocked = false) {
  const timeEntry = fakeTimeEntries(
    [
      {
        id: 'done',
        repairTicketId: 'T',
        mechanicId: 'm1',
        startedAt: at('08:00'),
        endedAt: at('09:00'),
      },
      {
        id: 'run',
        repairTicketId: 'T',
        mechanicId: 'm1',
        startedAt: at('10:00'),
        capAt: at('17:00'),
      },
      {
        id: 'own',
        repairTicketId: 'T',
        mechanicId: 'mc',
        startedAt: at('08:00'),
        endedAt: at('09:00'),
      },
    ],
    people,
  );
  const audit = jest.fn().mockResolvedValue({});
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    timeEntry,
    auditLog: { create: audit },
    mechanic: {
      findUnique: jest.fn((args: { where: { id: 'm1' | 'mc' } }) =>
        Promise.resolve(
          people[args.where.id]
            ? { id: args.where.id, ...people[args.where.id] }
            : null,
        ),
      ),
    },
    repairIssue: { count: jest.fn().mockResolvedValue(0) },
    repairTicket: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'T',
        repairStatus: status,
        isUnlocked,
        createdAt: at('07:00'),
        closedAt: status === 'CLOSED' ? at('11:00') : null,
        updatedAt: at('07:00'),
        assignments: [
          { mechanicId: 'm1', mechanic: { authUserId: 'user-ana' } },
        ],
      }),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  const prisma = {
    $transaction: (work: (t: typeof tx) => unknown) => work(tx),
  } as unknown as PrismaService;
  const service = new TimeCorrectionsService(prisma, new FakeSettings());
  const written = () =>
    (audit.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data;
  return { service, rows: timeEntry.rows, written };
}

beforeEach(() => jest.useFakeTimers({ now: at('12:00') }));
afterEach(() => jest.useRealTimers());

const code = (value: string) => ({ response: { code: value } });

describe('fixing time', () => {
  it('stops a running clock with the reason on record', async () => {
    const { service, rows, written } = setup();
    await service.stop('T', 'run', { reason }, chief, ability);
    expect(rows.find((r) => r.id === 'run')).toMatchObject({
      endedAt: at('12:00'),
      endSource: 'CHIEF',
      endReason: 'CORRECTED',
      correctedByName: 'Ramon',
    });
    expect(written()).toMatchObject({ action: 'TIME_STOPPED', note: reason });
  });

  it('changes a time and records before and after', async () => {
    const { service, written } = setup();
    await service.correct(
      'T',
      'done',
      { endedAt: iso('09:30'), reason },
      chief,
      ability,
    );
    expect(written()).toMatchObject({
      action: 'TIME_CORRECTED',
      changes: expect.arrayContaining([
        { field: 'endedAt', before: iso('09:00'), after: iso('09:30') },
      ]) as unknown,
    });
  });

  it('adds a missed entry', async () => {
    const { service, rows, written } = setup();
    await service.add(
      'T',
      {
        mechanicId: 'm1',
        startedAt: iso('09:00'),
        endedAt: iso('10:00'),
        reason,
      },
      chief,
      ability,
    );
    expect(rows).toHaveLength(4);
    expect(written()).toMatchObject({ action: 'TIME_ADDED' });
  });

  it('removes an entry, keeping it with the reason', async () => {
    const { service, rows, written } = setup();
    await service.remove('T', 'run', { reason }, chief, ability);
    expect(rows.find((r) => r.id === 'run')).toMatchObject({
      removedAt: at('12:00'),
      removeReason: reason,
      endedAt: at('12:00'),
    });
    expect(written()).toMatchObject({ action: 'TIME_REMOVED' });
  });

  it('refuses your own time, an overlap and a short reason', async () => {
    const { service } = setup();
    await expect(
      service.remove('T', 'own', { reason }, chief, ability),
    ).rejects.toMatchObject(code('OWN_ENTRY'));
    await expect(
      service.correct(
        'T',
        'done',
        { endedAt: iso('10:30'), reason },
        chief,
        ability,
      ),
    ).rejects.toMatchObject(code('TIME_OVERLAP'));
    await expect(
      service.stop('T', 'run', { reason: ' no ' }, chief, ability),
    ).rejects.toMatchObject(code('REASON_REQUIRED'));
  });

  it('keeps a closed ticket locked until it is unlocked', async () => {
    await expect(
      setup('CLOSED').service.remove('T', 'done', { reason }, chief, ability),
    ).rejects.toMatchObject(code('TICKET_LOCKED'));
    await expect(
      setup('CLOSED', true).service.remove(
        'T',
        'done',
        { reason },
        chief,
        ability,
      ),
    ).resolves.toBeDefined();
  });
});
