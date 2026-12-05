import { createHash } from 'node:crypto';
import { AiProviderError } from '../ai-provider';

// Spec 0042, AC-21: the tidy of a "What fixed it" note, and the one rule on its result

export const TIDY_MAX = 500;
export const EDIT_MIN = 5;

/** The note's fingerprint: SHA 256 hex of the trimmed text. */
export function noteHash(note: string): string {
  return createHash('sha256').update(note.trim()).digest('hex');
}

/** Every run of digits (with a decimal point or comma inside it) in a text. */
function numbers(text: string): string[] {
  return text.match(/\d+(?:[.,]\d+)*/g) ?? [];
}

/**
 * The AI rewords, never adds facts: every number or code with a digit in the result must appear
 * in the original, and the result is 500 characters at most (AC-21). Returns the text or null.
 */
export function acceptTidy(original: string, tidy: unknown): string | null {
  if (typeof tidy !== 'string') return null;
  const text = tidy.replace(/\s+/g, ' ').trim();
  if (!text || text.length > TIDY_MAX) return null;
  const seen = new Set(numbers(original));
  // A token such as "P0420" or "10W-40" counts by its digit runs too
  return numbers(text).every((n) => seen.has(n)) ? text : null;
}

export const TIDY_SCHEMA = {
  type: 'object',
  properties: {
    notes: {
      type: 'array',
      items: {
        type: 'object',
        properties: { note: { type: 'integer' }, text: { type: 'string' } },
        required: ['note', 'text'],
      },
    },
  },
  required: ['notes'],
};

export function buildTidyPrompt(notes: string[]): string {
  return [
    'You tidy notes a vehicle mechanic wrote about what fixed a repair issue.',
    'Reword each note into clear, plain English, one or two sentences. Fix spelling and grammar.',
    'Never add a fact, a part, a number or a cause that is not in the note. Keep every number and code exactly.',
    `Keep each result under ${TIDY_MAX} characters. Answer JSON: {"notes":[{"note":<number>,"text":<reworded>}]}.`,
    '',
    ...notes.map((n, i) => `Note ${i + 1}: ${JSON.stringify(n)}`),
  ].join('\n');
}

/** One result per note, null where the reply broke the rule or left it out. */
export function validateTidy(
  raw: unknown,
  originals: string[],
): (string | null)[] {
  const list = (raw as { notes?: unknown } | null)?.notes;
  if (!Array.isArray(list)) {
    throw new AiProviderError('The reply had no list of notes');
  }
  return originals.map((original, i) => {
    const entry = (list as Record<string, unknown>[]).find(
      (e) => e?.note === i + 1,
    );
    return entry ? acceptTidy(original, entry.text) : null;
  });
}
