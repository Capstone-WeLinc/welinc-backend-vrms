import { inputHash, outOfDate, stateOf } from './suggestion-rules';
import { type PromptInput, validateSuggestions } from './suggestion-prompt';

// covers: spec 0042 AC-6 (out of date), AC-8 (validation), AC-10a (states)

const issue = { description: '[Brakes] pedal soft', knowledgeEntryId: null };
const suggestion = {
  kind: 'KNOWN_FIX' as const,
  matchBy: 'MEANING' as const,
  knowledgeEntryId: 'e1',
  baseEntryVersion: 2,
  inputHash: inputHash(issue.description),
  embedModel: 'm',
};
const base = { status: 'ACTIVE' as const, version: 2 };

describe('outOfDate', () => {
  it('keeps an unchanged suggestion', () => {
    expect(outOfDate(suggestion, issue, base, 'm')).toBe(false);
  });

  it.each([
    ['new wording', { ...issue, description: 'pedal gone' }, base, 'm'],
    ['another link', { ...issue, knowledgeEntryId: 'e2' }, base, 'm'],
    ['a deactivated fix', issue, { ...base, status: 'INACTIVE' as const }, 'm'],
    ['a newer version', issue, { ...base, version: 3 }, 'm'],
    ['a deleted fix', issue, null, 'm'],
    ['another embed model', issue, base, 'other'],
  ])('is out of date after %s', (_name, now, entry, model) => {
    expect(outOfDate(suggestion, now, entry, model)).toBe(true);
  });

  it('keeps a deactivated fix the issue links itself, until the link goes', () => {
    const linked = { ...suggestion, matchBy: 'LINKED' as const };
    const inactive = { ...base, status: 'INACTIVE' as const };
    const withLink = { ...issue, knowledgeEntryId: 'e1' };
    expect(outOfDate(linked, withLink, inactive, 'm')).toBe(false);
    expect(outOfDate(linked, issue, inactive, 'm')).toBe(true);
  });
});

describe('stateOf', () => {
  it.each([
    [{ outOfDate: false }, false, 'READY'],
    [{ outOfDate: true }, true, 'STALE'],
    [{ outOfDate: true }, false, 'NONE'],
    [null, true, 'PENDING'],
    [null, false, 'NONE'],
  ])('%o with a job %s is %s', (current, job, state) => {
    expect(stateOf(current, job)).toBe(state);
  });
});

describe('validateSuggestions', () => {
  const input: PromptInput = {
    plate: 'ABC 123',
    model: 'Truck',
    history: [
      { repairNumber: 'REP-20260101-0001', status: 'CLOSED', issues: [] },
    ],
    issues: [
      {
        text: 'a',
        similar: [],
        flags: [],
        base: { name: 'Fix', symptoms: 's', steps: [], safetyNote: null },
      },
      { text: 'b', similar: [], flags: [], base: null },
    ],
  };

  it('keeps at most 3 short notes and drops one naming an unseen repair', () => {
    const [first] = validateSuggestions(
      {
        issues: [
          {
            issue: 1,
            notes: [
              'Same as REP-20260101-0001',
              'See REP-20990101-9999',
              'x'.repeat(201),
              'two',
              'three',
              'four',
            ],
          },
        ],
      },
      input,
    );
    expect(first).toEqual({
      notes: ['Same as REP-20260101-0001', 'two', 'three'],
    });
  });

  it('trims a guess to its limits and drops one naming an unseen repair', () => {
    const guess = (cause: string) =>
      validateSuggestions(
        {
          issues: [
            {
              issue: 2,
              causes: [cause, 'b', 'c', 'd'],
              parts: ['1', '2', '3', '4', '5', '6'],
              hours: 900,
            },
          ],
        },
        input,
      )[1];
    expect(guess('a')).toEqual({
      guess: {
        causes: ['a', 'b', 'c'],
        parts: ['1', '2', '3', '4', '5'],
        hours: null,
        safetyNote: null,
      },
    });
    expect(guess('like REP-20990101-9999')).toBeNull();
  });

  it('refuses a reply with no list', () => {
    expect(() => validateSuggestions({}, input)).toThrow('no list');
  });
});
