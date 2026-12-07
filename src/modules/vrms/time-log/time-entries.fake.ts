import type { TimeEntry } from '@prisma/client';

// An in memory stand in for prisma.timeEntry in unit tests. It holds the database's two rules
// (one running clock per person, an end after its start), so a test fails where Postgres would.

type Row = TimeEntry;
type Where = Record<string, unknown>;

export type FakePeople = Record<string, { name: string; authUserId: string }>;

function matches(row: Row, where: Where, people: FakePeople): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') {
      return (want as Where[]).some((w) => matches(row, w, people));
    }
    if (key === 'mechanic') {
      return (
        people[row.mechanicId]?.authUserId ===
        (want as { authUserId: string }).authUserId
      );
    }
    const value = row[key as keyof Row];
    if (want === null || typeof want !== 'object' || want instanceof Date) {
      return value === want;
    }
    const op = want as {
      in?: unknown[];
      not?: unknown;
      gt?: Date;
      lt?: Date;
      lte?: Date;
    };
    if (op.in) return op.in.includes(value);
    if ('not' in op) return value !== op.not;
    if (op.gt) return value != null && (value as Date) > op.gt;
    if (op.lte) return value != null && (value as Date) <= op.lte;
    if (op.lt) return value != null && (value as Date) < op.lt;
    return false;
  });
}

export function fakeTimeEntries(
  seed: (Partial<Row> &
    Pick<Row, 'repairTicketId' | 'mechanicId' | 'startedAt'>)[] = [],
  people: FakePeople = {},
) {
  let ids = 0;
  const blank = (data: Partial<Row>): Row =>
    ({
      id: `entry-${++ids}`,
      endedAt: null,
      capAt: new Date('2099-01-01T00:00:00Z'),
      startSource: 'PHONE',
      endSource: null,
      endReason: null,
      offline: false,
      adjusted: false,
      backdated: false,
      correctedAt: null,
      correctedByUserId: null,
      correctedByName: null,
      removedAt: null,
      removedByUserId: null,
      removedByName: null,
      removeReason: null,
      ...data,
    }) as Row;
  const rows: Row[] = seed.map(blank);

  const check = () => {
    const running = new Set<string>();
    for (const row of rows) {
      if (row.endedAt && row.endedAt <= row.startedAt) {
        throw new Error('time_entries_end_after_start');
      }
      if (!row.endedAt && !row.removedAt) {
        if (running.has(row.mechanicId)) {
          throw new Error('time_entries_one_running');
        }
        running.add(row.mechanicId);
      }
    }
  };
  const view = (row: Row) => ({
    ...row,
    mechanic: people[row.mechanicId] ?? { name: 'Mechanic', authUserId: '' },
    repairTicket: {
      vehicle: { plateNumber: `PLATE ${row.repairTicketId}` },
    },
  });
  const find = (where: Where = {}) =>
    rows
      .filter((r) => matches(r, where, people))
      .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());

  return {
    rows,
    findMany: jest.fn((args: { where?: Where } = {}) =>
      Promise.resolve(find(args.where).map(view)),
    ),
    findUnique: jest.fn((args: { where: Where }) => {
      const row = find(args.where)[0];
      return Promise.resolve(row ? view(row) : null);
    }),
    findUniqueOrThrow: jest.fn((args: { where: Where }) => {
      const row = find(args.where)[0];
      if (!row) return Promise.reject(new Error('Not found'));
      return Promise.resolve(view(row));
    }),
    create: jest.fn((args: { data: Partial<Row> }) => {
      if (rows.some((r) => r.id === args.data.id)) {
        return Promise.reject(new Error('time_entries_pkey'));
      }
      const row = blank(args.data);
      rows.push(row);
      check();
      return Promise.resolve({ ...row });
    }),
    update: jest.fn((args: { where: Where; data: Partial<Row> }) => {
      const row = find(args.where)[0];
      Object.assign(row, args.data);
      check();
      return Promise.resolve({ ...row });
    }),
    updateMany: jest.fn((args: { where: Where; data: Partial<Row> }) => {
      const hit = find(args.where);
      for (const row of hit) Object.assign(row, args.data);
      check();
      return Promise.resolve({ count: hit.length });
    }),
    deleteMany: jest.fn((args: { where: Where }) => {
      const gone = find(args.where);
      for (const row of gone) rows.splice(rows.indexOf(row), 1);
      return Promise.resolve({ count: gone.length });
    }),
  };
}
