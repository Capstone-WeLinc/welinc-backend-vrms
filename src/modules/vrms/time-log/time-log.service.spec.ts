import { PrismaService } from '../../../shared/prisma.service';
import { FakeSettings } from '../../../settings/settings.fake';
import type { AuthUser } from '../../../auth/account-check';
import { TimeLogService } from './time-log.service';
import { fakeTimeEntries } from './time-entries.fake';
import type { StartTimeDto } from './time-log.dto';

// covers: spec 0039 AC-2, AC-4, AC-5, AC-11, AC-12, AC-16, AC-19

const at = (time: string) => new Date(`2026-12-08T${time}:00+08:00`);
const iso = (time: string) => at(time).toISOString();
const ana = { sub: 'user-ana', email: 'ana@welinc.com' } as AuthUser;
const ben = { sub: 'user-ben', email: 'ben@welinc.com' } as AuthUser;
const people = { m1: { name: 'Ana', authUserId: ana.sub } };

type Status = 'IN_PROGRESS' | 'FOR_VERIFICATION' | 'ASSIGNED';

function setup(
  seed: Parameters<typeof fakeTimeEntries>[0] = [],
  options: {
    status?: Status;
    assignedAt?: Date;
    audit?: { createdAt: Date; changes: unknown }[];
  } = {},
) {
  const timeEntry = fakeTimeEntries(seed, people);
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    timeEntry,
    auditLog: {
      findMany: jest.fn().mockResolvedValue(options.audit ?? []),
    },
    repairTicket: {
      findUnique: jest.fn().mockResolvedValue({
        repairStatus: options.status ?? 'IN_PROGRESS',
        workStartedAt: at('08:00'),
        closedAt: null,
        statusChangedAt: at('08:00'),
        vehicle: { plateNumber: 'ABC 1234' },
        assignments: [
          {
            mechanicId: 'm1',
            assignedAt: options.assignedAt ?? at('07:00'),
            mechanic: { authUserId: ana.sub },
          },
        ],
      }),
    },
  };
  const prisma = {
    $transaction: (work: (t: typeof tx) => unknown) => work(tx),
    timeEntry,
  } as unknown as PrismaService;
  const service = new TimeLogService(prisma, new FakeSettings());
  return { service, rows: timeEntry.rows, tx };
}

const start = (extra: Partial<StartTimeDto> = {}): StartTimeDto => ({
  entryId: 'new',
  source: 'WEB',
  ...extra,
});
const running = (ticket: string, from: string) => ({
  id: `run-${ticket}`,
  repairTicketId: ticket,
  mechanicId: 'm1',
  startedAt: at(from),
  capAt: at('17:00'),
});
const ended = (ticket: string, from: string, to: string) => ({
  ...running(ticket, from),
  id: `${ticket}-${from}`,
  endedAt: at(to),
  endReason: 'PAUSE' as const,
});

beforeEach(() => jest.useFakeTimers({ now: at('11:00') }));
afterEach(() => jest.useRealTimers());

describe('start', () => {
  it('starts a clock at now with its cap', async () => {
    const { service, rows } = setup();
    const result = await service.start('B', start(), ana);
    expect(result).toMatchObject({
      alreadyRunning: false,
      switched: null,
      adjusted: false,
      trimmed: [],
      entry: { id: 'new', startedAt: iso('11:00'), endedAt: null },
    });
    expect(rows[0].capAt).toEqual(at('17:00'));
  });

  it('ends the clock on another truck at the new start and names it', async () => {
    const { service, rows } = setup([running('A', '09:00')]);
    const result = await service.start('B', start(), ana);
    expect(result.switched).toEqual({
      entryId: 'run-A',
      ticketId: 'A',
      plate: 'ABC 1234',
    });
    expect(rows[0]).toMatchObject({
      endedAt: at('11:00'),
      endReason: 'SWITCH',
    });
    expect(rows.filter((r) => !r.endedAt)).toHaveLength(1);
  });

  it('answers the same entry when sent twice, and the running one from a second device', async () => {
    const { service, rows } = setup();
    await service.start('B', start(), ana);
    await expect(service.start('B', start(), ana)).resolves.toMatchObject({
      alreadyRunning: false,
      entry: { id: 'new' },
    });
    await expect(
      service.start('B', start({ entryId: 'other' }), ana),
    ).resolves.toMatchObject({ alreadyRunning: true, entry: { id: 'new' } });
    expect(rows).toHaveLength(1);
  });

  it('refuses someone not on the ticket', async () => {
    const { service } = setup();
    await expect(service.start('B', start(), ben)).rejects.toMatchObject({
      response: { code: 'NOT_ASSIGNED' },
    });
  });

  it('refuses a live start outside In progress', async () => {
    const { service, rows } = setup([], { status: 'ASSIGNED' });
    await expect(service.start('B', start(), ana)).rejects.toMatchObject({
      response: { code: 'TICKET_NOT_IN_PROGRESS' },
    });
    expect(rows).toHaveLength(0);
  });

  it('takes an offline start from before the ticket left In progress, ending it there', async () => {
    const { service, rows } = setup([], {
      status: 'FOR_VERIFICATION',
      audit: [
        {
          createdAt: at('10:30'),
          changes: [
            {
              field: 'repairStatus',
              before: 'IN_PROGRESS',
              after: 'FOR_VERIFICATION',
            },
          ],
        },
      ],
    });
    await service.start('B', start({ at: iso('09:00'), source: 'PHONE' }), ana);
    expect(rows[0]).toMatchObject({
      startedAt: at('09:00'),
      endedAt: at('10:30'),
      endReason: 'STATUS',
      offline: true,
      adjusted: false,
    });
  });

  it('moves impossible times to the nearest possible one and marks them', async () => {
    const future = setup();
    await future.service.start('B', start({ at: iso('12:00') }), ana);
    expect(future.rows[0]).toMatchObject({
      startedAt: at('11:00'),
      adjusted: true,
    });

    const early = setup([], { assignedAt: at('10:00') });
    await early.service.start('B', start({ at: iso('09:00') }), ana);
    expect(early.rows[0]).toMatchObject({
      startedAt: at('10:00'),
      adjusted: true,
    });
  });

  it('fits a late replay in front of a clock already running (lane held back)', async () => {
    const { service, rows } = setup([running('B', '10:00')]);
    await service.start('A', start({ at: iso('09:00') }), ana);
    expect(rows[1]).toMatchObject({
      startedAt: at('09:00'),
      endedAt: at('10:00'),
      endReason: 'SWITCH',
    });
    await expect(
      service.pause(
        'A',
        { entryId: 'new', at: iso('10:00'), source: 'PHONE' },
        ana,
      ),
    ).resolves.toMatchObject({ deleted: false, trimmed: [] });
    expect(rows[0].endedAt).toBeNull();
  });

  it('refuses a start with nothing left to log', async () => {
    const { service } = setup([ended('A', '09:00', '11:00')], {
      status: 'FOR_VERIFICATION',
      audit: [
        {
          createdAt: at('10:00'),
          changes: [
            {
              field: 'repairStatus',
              before: 'IN_PROGRESS',
              after: 'FOR_VERIFICATION',
            },
          ],
        },
      ],
    });
    await expect(
      service.start('B', start({ at: iso('09:30') }), ana),
    ).rejects.toMatchObject({ response: { code: 'NOTHING_LEFT' } });
  });

  it('limits a backdated start, measured from the tap', async () => {
    const { service } = setup();
    await expect(
      service.start('B', start({ at: iso('08:00'), backdated: true }), ana),
    ).rejects.toMatchObject({ response: { code: 'BACKDATE_TOO_FAR' } });

    const replay = setup();
    await replay.service.start(
      'B',
      start({ at: iso('08:00'), backdated: true, tappedAt: iso('09:30') }),
      ana,
    );
    expect(replay.rows[0]).toMatchObject({ backdated: true, offline: true });
  });
});

describe('pause', () => {
  const pause = (entryId: string, time?: string) => ({
    entryId,
    source: 'PHONE' as const,
    ...(time && { at: iso(time) }),
  });

  it('ends the running clock', async () => {
    const { service, rows } = setup([running('A', '09:00')]);
    await service.pause('A', pause('run-A'), ana);
    expect(rows[0]).toMatchObject({
      endedAt: at('11:00'),
      endReason: 'PAUSE',
      endSource: 'PHONE',
    });
  });

  it('only ever moves an end earlier', async () => {
    const { service, rows } = setup([ended('A', '09:00', '10:00')]);
    await service.pause('A', pause('A-09:00', '10:30'), ana);
    expect(rows[0].endedAt).toEqual(at('10:00'));
    await service.pause('A', pause('A-09:00', '09:50'), ana);
    expect(rows[0].endedAt).toEqual(at('09:50'));
  });

  it('says what was trimmed when a later clock already took the time', async () => {
    const { service } = setup([
      { ...ended('A', '10:00', '10:20'), endReason: 'SWITCH' as const },
    ]);
    await expect(
      service.pause('A', pause('A-10:00', '10:30'), ana),
    ).resolves.toMatchObject({
      trimmed: [{ from: iso('10:20'), to: iso('10:30') }],
    });
  });

  it('never ends past the cap', async () => {
    const { service, rows } = setup([
      { ...running('A', '09:00'), capAt: at('10:00') },
    ]);
    await service.pause('A', pause('run-A'), ana);
    expect(rows[0]).toMatchObject({ endedAt: at('10:00'), adjusted: true });
  });

  it('deletes an entry left with no time', async () => {
    const { service, rows } = setup([running('A', '10:00')]);
    await expect(
      service.pause('A', pause('run-A', '09:00'), ana),
    ).resolves.toMatchObject({ entry: null, deleted: true });
    expect(rows).toHaveLength(0);
  });

  it("answers 404 for someone else's entry", async () => {
    const { service } = setup([running('A', '09:00')]);
    await expect(service.pause('A', pause('run-A'), ben)).rejects.toMatchObject(
      { response: { code: 'ENTRY_NOT_FOUND' } },
    );
  });
});

describe('today (AC-16)', () => {
  it('adds up today only, the running clock included', async () => {
    const { service } = setup([
      {
        ...ended('A', '09:00', '10:00'),
        startedAt: new Date('2026-12-07T23:00:00+08:00'),
        endedAt: at('01:00'),
      },
      running('B', '10:30'),
    ]);
    await expect(service.today(ana)).resolves.toMatchObject({
      seconds: 3600 + 1800,
      running: { ticketId: 'B', startedAt: iso('10:30') },
    });
  });
});
