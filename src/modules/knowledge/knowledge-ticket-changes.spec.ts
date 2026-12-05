import { StepOrigin } from '@prisma/client';
import {
  applyChange,
  groupChanges,
  groupKey,
  normalise,
  StepChange,
} from './knowledge-ticket-changes';
import { sortRows, ReviewRow } from './knowledge-review';

const step = (over: Partial<StepChange>): StepChange => ({
  entryId: 'e1',
  ticketId: 't1',
  text: 'Check air dryer purge valve',
  originalText: null,
  origin: StepOrigin.ADDED,
  editedAt: null,
  at: new Date('2026-12-01T00:00:00Z'),
  ...over,
});

describe('ticket change groups (spec 0044 AC-29)', () => {
  it('normalises case, edges and inner spaces', () => {
    expect(normalise('  Check   Air dryer ')).toBe('check air dryer');
  });

  it('groups Added steps by normalised text and counts tickets, not rows', () => {
    const groups = groupChanges([
      step({ ticketId: 't1' }),
      step({ ticketId: 't2', text: 'check air  dryer purge valve' }),
      step({ ticketId: 't2', text: 'Check air dryer purge valve' }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ kind: 'ADDED', tickets: 2 });
  });

  it('groups Reworded by (original, new); a copy never edited is no change', () => {
    const reworded = (ticketId: string, was: string | null) =>
      step({
        ticketId,
        origin: StepOrigin.KNOWN_FIX,
        text: 'Torque to 450 Nm',
        originalText: was,
        editedAt: new Date('2026-12-02T00:00:00Z'),
      });
    const groups = groupChanges([
      reworded('t1', 'Torque to spec'),
      reworded('t2', 'torque to  spec'),
      reworded('t3', null),
      step({ origin: StepOrigin.KNOWN_FIX }),
    ]);
    expect(groups.map((g) => [g.kind, g.was, g.tickets])).toEqual(
      expect.arrayContaining([
        ['REWORDED', 'Torque to spec', 2],
        ['REWORDED', null, 1],
      ]),
    );
    expect(groups).toHaveLength(2);
  });

  it('gives a stable 64 character key', () => {
    expect(groupKey('ADDED', 'A  b', null)).toBe(
      groupKey('ADDED', 'a b', null),
    );
    expect(groupKey('ADDED', 'a b', null)).toHaveLength(64);
  });

  it('appends an Added group, replaces the matching step for Reworded, else appends with a note', () => {
    const steps = ['Lift the truck', 'Torque to spec'];
    expect(
      applyChange(steps, { kind: 'ADDED', label: 'Bleed lines', was: null }),
    ).toMatchObject({ index: 2, appendedFallback: false });
    expect(
      applyChange(steps, {
        kind: 'REWORDED',
        label: 'Torque to 450 Nm',
        was: 'torque to  SPEC',
      }),
    ).toMatchObject({
      steps: ['Lift the truck', 'Torque to 450 Nm'],
      index: 1,
      appendedFallback: false,
    });
    expect(
      applyChange(steps, {
        kind: 'REWORDED',
        label: 'X',
        was: 'nothing like it',
      }),
    ).toMatchObject({ index: 2, appendedFallback: true });
  });
});

describe('sortRows (spec 0044 AC-28)', () => {
  const row = (key: string, unsafe: boolean, day: number): ReviewRow => ({
    type: 'NEEDS_REVIEW',
    key,
    entryId: null,
    title: key,
    reason: '',
    count: 1,
    since: new Date(Date.UTC(2026, 11, day)),
    unsafe,
    payload: null,
  });

  it('puts unsafe first, then the longest waiting', () => {
    expect(
      sortRows([
        row('new', false, 5),
        row('unsafe', true, 4),
        row('old', false, 1),
      ]).map((r) => r.key),
    ).toEqual(['unsafe', 'old', 'new']);
  });
});
