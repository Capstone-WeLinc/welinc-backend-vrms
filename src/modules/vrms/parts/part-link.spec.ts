import { partKey, resolvePartLinks } from './part-link';

// covers: spec 0051 AC-11 (linking on write) and AC-16 (one key rule)

const PADS = 'aaaaaaaa-1111-4111-8111-111111111111';
const OLD = 'aaaaaaaa-2222-4222-8222-222222222222';

type Value = {
  id: string;
  list: string;
  name: string;
  nameKey: string;
  isActive: boolean;
};
const VALUES: Value[] = [
  {
    id: PADS,
    list: 'part',
    name: 'Front brake pad set',
    nameKey: 'front brake pad set',
    isActive: true,
  },
  {
    id: OLD,
    list: 'part',
    name: 'Fan belt',
    nameKey: 'fan belt',
    isActive: false,
  },
  {
    id: 'aaaaaaaa-3333-4333-8333-333333333333',
    list: 'hold_reason',
    name: 'Waiting for parts',
    nameKey: 'waiting for parts',
    isActive: true,
  },
];

/** Answers the helper's own query, so a missing list or active filter shows. */
const client = () => {
  const findMany = jest.fn(
    (args: {
      where: {
        list: string;
        OR: {
          id?: { in: string[] };
          nameKey?: { in: string[] };
          isActive?: boolean;
        }[];
      };
    }) =>
      Promise.resolve(
        VALUES.filter(
          (v) =>
            v.list === args.where.list &&
            args.where.OR.some(
              (o) =>
                (!o.id || o.id.in.includes(v.id)) &&
                (!o.nameKey || o.nameKey.in.includes(v.nameKey)) &&
                (o.isActive === undefined || o.isActive === v.isActive),
            ),
        ),
      ),
  );
  return { lookupValue: { findMany } };
};
const resolve = (
  lines: { partId?: string | null; text: string }[],
  kept?: Set<string>,
) =>
  resolvePartLinks(
    client() as unknown as Parameters<typeof resolvePartLinks>[0],
    lines,
    kept,
  );

describe('resolvePartLinks (spec 0051, AC-11)', () => {
  it('links an exact name by itself and leaves the text as typed', async () => {
    expect(
      await resolve([
        { text: 'front brake pad set ' },
        { text: 'brake pads front' },
        { text: 'fan belt' },
        { text: '  ' },
      ]),
    ).toEqual([
      { partId: PADS, text: 'front brake pad set ' },
      { partId: null, text: 'brake pads front' },
      // A retired value links nothing new
      { partId: null, text: 'fan belt' },
      { partId: null, text: '  ' },
    ]);
  });

  it('a picked value names an empty or near equal text, never a different one', async () => {
    expect(
      await resolve([
        { partId: PADS, text: '' },
        { partId: PADS, text: 'front  brake PAD set' },
        { partId: PADS, text: 'Pads, TRW brand' },
      ]),
    ).toEqual([
      { partId: PADS, text: 'Front brake pad set' },
      { partId: PADS, text: 'Front brake pad set' },
      { partId: PADS, text: 'Pads, TRW brand' },
    ]);
  });

  it('refuses a value of another list, an unknown one and a retired one', async () => {
    for (const partId of [VALUES[2].id, 'nope', OLD]) {
      await expect(resolve([{ partId, text: 'x' }])).rejects.toMatchObject({
        response: {
          code: 'VALIDATION_FAILED',
          message: ['Pick a part from the list, or type it'],
        },
      });
    }
  });

  it('keeps a retired value the ticket already had', async () => {
    expect(
      await resolve([{ partId: OLD, text: 'Fan belt' }], new Set([OLD])),
    ).toEqual([{ partId: OLD, text: 'Fan belt' }]);
  });
});

describe('partKey (AC-16)', () => {
  it('is the list value, or the trimmed lowercased text', () => {
    expect(partKey(PADS, 'anything')).toBe(`p:${PADS}`);
    expect(partKey(null, ' Clutch DISC ')).toBe('t:clutch disc');
  });
});
