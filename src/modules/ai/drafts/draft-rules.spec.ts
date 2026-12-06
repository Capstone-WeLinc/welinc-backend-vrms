import { AiProviderError } from '../ai-provider';
import {
  sourcesForSteps,
  storeStepSources,
  draftHours,
  draftName,
  draftParts,
  median,
  overlapShare,
  pickSources,
  validateDraft,
  type SourceIssue,
} from './draft-rules';

// covers: spec 0042 AC-20
const issue = (
  id: string,
  days: number,
  hours: number | null,
): SourceIssue => ({
  id,
  note: `note ${id}`,
  description: `problem ${id}`,
  hoursSpent: hours,
  ticketId: `t-${id}`,
  repairNumber: `R-${id}`,
  closedAt: new Date(Date.UTC(2026, 10, 30 - days)),
});

describe('draft sources', () => {
  it('takes the newest 20 by close date', () => {
    const all = Array.from({ length: 34 }, (_, i) => issue(`i${i}`, i, null));
    const used = pickSources(all);
    expect(used).toHaveLength(20);
    expect(used[0].id).toBe('i0');
    expect(used.at(-1)?.id).toBe('i19');
  });

  it('uses the median hours in quarter steps, null when none has any', () => {
    expect(median([1, 3, 2])).toBe(2);
    expect(
      draftHours([issue('a', 1, 1.1), issue('b', 2, 2.2), issue('c', 3, null)]),
    ).toBe(1.75);
    expect(draftHours([issue('a', 1, null)])).toBeNull();
  });

  it('keeps parts on at least half of the tickets with the median quantity', () => {
    const rows = [
      { ticketId: 'a', description: 'Brake pad', quantity: 2 },
      { ticketId: 'b', description: 'brake pad', quantity: 4 },
      { ticketId: 'c', description: 'Brake pad', quantity: 2 },
      { ticketId: 'a', description: 'Rare bolt', quantity: 1 },
    ];
    expect(draftParts(rows, 4)).toEqual([{ name: 'Brake pad', quantity: 2 }]);
  });

  it('counts the share of the requested sources an earlier draft has', () => {
    expect(overlapShare(['a', 'b', 'c', 'd'], ['a', 'b', 'x'])).toBe(0.5);
    expect(overlapShare([], ['a'])).toBe(0);
  });

  it('numbers a taken name inside 100 characters', () => {
    expect(draftName('Rear brake squeal', 1)).toBe('Rear brake squeal');
    expect(draftName('Rear brake squeal', 2)).toBe(
      'Rear brake squeal (draft 2)',
    );
    expect(draftName('x'.repeat(100), 3)).toHaveLength(100);
  });
});

describe('validateDraft', () => {
  const sources = [issue('a', 1, null), issue('b', 2, null)];
  const cats = [{ id: 'c1', name: 'Brakes' }];
  const good = {
    name: 'Rear brake squeal',
    category: 1,
    priority: 'HIGH',
    symptoms: 'Squeal when braking at low speed',
    steps: [{ text: 'Replace the pads', notes: [1, 2, 9] }],
  };

  it('reads a good reply, mapping note numbers to issue ids and dropping unknown ones', () => {
    const out = validateDraft(good, sources, cats);
    expect(out.categoryId).toBe('c1');
    expect(out.steps[0].sourceIssueIds).toEqual(['a', 'b']);
    expect(out.descriptionTemplate).toBeNull();
  });

  it.each([
    { ...good, name: 'ab' },
    { ...good, category: 5 },
    { ...good, priority: 'NOW' },
    { ...good, steps: [] },
    { ...good, steps: [{ text: 'x', notes: [] }] },
    { ...good, safetyNote: 'x'.repeat(501) },
  ])('refuses a reply the editor would reject', (reply) => {
    expect(() => validateDraft(reply, sources, cats)).toThrow(AiProviderError);
  });
});

describe('sourcesForSteps (spec 0042 AC-20)', () => {
  const stored = storeStepSources([
    { text: 'Drain the coolant', issueIds: ['a'] },
    { text: 'Replace the hose', issueIds: ['b', 'c'] },
  ]);

  it('keeps sources on their own steps after a reorder and an added step', () => {
    const steps = [
      { text: 'Replace the hose' },
      { text: 'Check the clamps' },
      { text: 'Drain the coolant' },
    ];
    expect(sourcesForSteps(stored, steps)).toEqual([['b', 'c'], [], ['a']]);
  });

  it('drops the sources of a step whose text was changed', () => {
    expect(
      sourcesForSteps(stored, [
        { text: 'Drain and flush the coolant' },
        { text: 'Replace the hose' },
      ]),
    ).toEqual([[], ['b', 'c']]);
  });

  it('ignores spacing differences and uses each stored step once', () => {
    const twice = storeStepSources([{ text: 'Test drive', issueIds: ['x'] }]);
    expect(
      sourcesForSteps(twice, [
        { text: ' Test  drive ' },
        { text: 'Test drive' },
      ]),
    ).toEqual([['x'], []]);
  });

  it('answers no sources for anything that is not the stored list', () => {
    expect(
      sourcesForSteps({ '0': ['a'] }, [{ text: 'Drain the coolant' }]),
    ).toEqual([[]]);
  });
});
