import { RepairStatus } from '@prisma/client';
import { overrideMove, TICKET_MOVES } from '../ticket-transitions';
import { MoveClock, moveClocks } from './move-clocks';
import { fakeTimeEntries } from './time-entries.fake';

// covers: spec 0039 AC-6 and AC-7, on every status move

const at = (time: string) => new Date(`2026-12-08T${time}:00+08:00`);
const NOW = at('11:00');
const people = {
  m1: { name: 'Ana', authUserId: 'user-ana' },
  m2: { name: 'Ben', authUserId: 'user-ben' },
};

const clock = (extra: Partial<MoveClock> = {}): MoveClock => ({
  rules: { shiftEndMinutes: 17 * 60, overtimeHours: 3 },
  statusChangedAt: at('08:00'),
  source: 'SYSTEM',
  ...extra,
});

function makeTx(seed: Parameters<typeof fakeTimeEntries>[0] = []) {
  const timeEntry = fakeTimeEntries(seed, people);
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    timeEntry,
    ticketAssignment: {
      findFirst: jest.fn(
        (args: { where: { mechanic: { authUserId: string } } }) => {
          const id = Object.entries(people).find(
            ([, p]) => p.authUserId === args.where.mechanic.authUserId,
          )?.[0];
          return Promise.resolve(
            id ? { mechanicId: id, assignedAt: at('07:00') } : null,
          );
        },
      ),
    },
  };
  return { tx: tx as never, rows: timeEntry.rows };
}

const running = (mechanicId: string, ticket = 'T', from = '09:00') => ({
  id: `${mechanicId}-${ticket}`,
  repairTicketId: ticket,
  mechanicId,
  startedAt: at(from),
  capAt: at('17:00'),
});

const moves = [
  ...TICKET_MOVES.flatMap((m) => m.from.map((from) => ({ move: m, from }))),
  // The Admin override, from and to every core status
  ...(
    ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'FOR_VERIFICATION', 'CLOSED'] as const
  ).flatMap((from) =>
    (
      [
        'OPEN',
        'ASSIGNED',
        'IN_PROGRESS',
        'FOR_VERIFICATION',
        'CLOSED',
        'CANCELLED',
      ] as const
    )
      .filter((to) => to !== from)
      .map((to) => ({ move: overrideMove(from, to), from })),
  ),
].map((m) => ({ ...m, name: `${m.move.id} ${m.from} to ${m.move.to}` }));

const run = (
  tx: never,
  move: { id: string; to: RepairStatus },
  from: RepairStatus,
  actor: string | null,
  extra?: MoveClock,
) => moveClocks(tx, { id: 'T', repairStatus: from }, move, actor, NOW, extra);

describe.each(moves)('$name', ({ move, from }) => {
  const ownStart = move.id === 'M3' || move.id === 'M8';

  it('passes on a ticket with no time, for someone who is no mechanic', async () => {
    const { tx, rows } = makeTx();
    await expect(
      run(tx, move, from, 'user-chief', clock()),
    ).resolves.toMatchObject({ switched: null });
    expect(rows).toHaveLength(0);
  });

  it('passes for the system, with no clock details', async () => {
    const { tx, rows } = makeTx();
    await run(tx, move, from, null);
    expect(rows).toHaveLength(0);
  });

  it("starts only the caller's own clock, and only on Start work or Resume", async () => {
    const { tx, rows } = makeTx();
    await run(tx, move, from, 'user-ana', clock());
    expect(rows.map((r) => r.mechanicId)).toEqual(ownStart ? ['m1'] : []);
  });

  if (from === 'IN_PROGRESS') {
    it('ends every running clock on the ticket, and no other ticket', async () => {
      const { tx, rows } = makeTx([running('m1'), running('m2', 'OTHER')]);
      await run(tx, move, from, 'user-chief', clock());
      expect(rows[0]).toMatchObject({ endedAt: NOW, endReason: 'STATUS' });
      expect(rows[1].endedAt).toBeNull();
    });
  }
});

describe('the tap time', () => {
  const start = TICKET_MOVES.find((m) => m.id === 'M3')!;
  const send = TICKET_MOVES.find((m) => m.id === 'M4')!;

  it('starts an offline Start work at the tap, with its entry id', async () => {
    const { tx, rows } = makeTx();
    const result = await run(
      tx,
      start,
      'ASSIGNED',
      'user-ana',
      clock({ at: at('09:00'), entryId: 'phone-1', source: 'PHONE' }),
    );
    expect(result.effectiveAt).toEqual(at('09:00'));
    expect(rows[0]).toMatchObject({
      id: 'phone-1',
      startedAt: at('09:00'),
      startSource: 'PHONE',
      offline: true,
      adjusted: false,
    });
  });

  it('never starts before the ticket reached its status, and marks it', async () => {
    const { tx, rows } = makeTx();
    await run(tx, start, 'ASSIGNED', 'user-ana', clock({ at: at('07:30') }));
    expect(rows[0]).toMatchObject({ startedAt: at('08:00'), adjusted: true });
  });

  it('switches off the clock on another truck', async () => {
    const { tx, rows } = makeTx([running('m1', 'OTHER')]);
    const result = await run(tx, start, 'ASSIGNED', 'user-ana', clock());
    expect(result.switched).toEqual({ entryId: 'm1-OTHER', ticketId: 'OTHER' });
    expect(rows[0]).toMatchObject({ endedAt: NOW, endReason: 'SWITCH' });
  });

  it("ends the sender's clock at the tap and the others at the move", async () => {
    const { tx, rows } = makeTx([running('m1'), running('m2')]);
    const result = await run(
      tx,
      send,
      'IN_PROGRESS',
      'user-ana',
      clock({ at: at('10:00') }),
    );
    expect(result.effectiveAt).toEqual(at('10:00'));
    expect(rows[0].endedAt).toEqual(at('10:00'));
    expect(rows[1].endedAt).toEqual(NOW);
  });

  it.each([
    ['the clock already runs', [running('m1')], undefined],
    ['the entry id is taken', [running('m2', 'OTHER')], 'm2-OTHER'],
  ])('lets the move through when %s', async (_name, seed, entryId) => {
    const { tx, rows } = makeTx(seed);
    await expect(
      run(tx, start, 'ASSIGNED', 'user-ana', clock({ entryId })),
    ).resolves.toMatchObject({ switched: null });
    expect(rows).toHaveLength(seed.length);
  });
});
