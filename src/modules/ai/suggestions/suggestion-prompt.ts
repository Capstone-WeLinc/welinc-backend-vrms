import { AiProviderError } from '../ai-provider';

// Spec 0042, AC-8: one generation call for all of a ticket's issues, and the checks on its reply

export const NOTE_LIMIT = 3;
export const NOTE_LENGTH = 200;
const CAUSE_LIMIT = 3;
const PART_LIMIT = 5;
const TEXT_LENGTH = 300;
const SAFETY_LENGTH = 500;

export type PromptCase = {
  repairNumber: string;
  similarity: number;
  problem: string;
  /** The checked fix note only (AC-25); never an unchecked note, a name or a cost. */
  fix: string | null;
  parts: string[];
  hours: number | null;
};

export type PromptIssue = {
  text: string;
  similar: PromptCase[];
  /** The known fix this issue's suggestion is built on, or null for a guess. */
  base: {
    name: string;
    symptoms: string;
    steps: string[];
    safetyNote: string | null;
  } | null;
  flags: { reason: string; note: string | null }[];
};

export type PromptInput = {
  plate: string;
  model: string;
  history: { repairNumber: string; status: string; issues: string[] }[];
  issues: PromptIssue[];
};

export type Guess = {
  causes: string[];
  parts: string[];
  hours: number | null;
  safetyNote: string | null;
};

/** What the reply held for one issue; null parts mean nothing usable came back for it. */
export type IssueAnswer = { notes: string[] } | { guess: Guess } | null;

const strings = { type: 'array', items: { type: 'string' } };

export const SUGGESTION_SCHEMA = {
  type: 'object',
  properties: {
    issues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          issue: { type: 'integer' },
          notes: strings,
          causes: strings,
          parts: strings,
          hours: { type: 'number' },
          safetyNote: { type: 'string' },
        },
        required: ['issue'],
      },
    },
  },
  required: ['issues'],
};

export function buildSuggestionPrompt(input: PromptInput): string {
  const lines = [
    'You help truck mechanics at a fleet repair shop.',
    `Truck: ${input.plate} (${input.model})`,
  ];
  if (input.history.length) {
    lines.push('', "This truck's recent repairs:");
    for (const h of input.history) {
      lines.push(
        `  - ${h.repairNumber} (${h.status}): ${h.issues.join('; ') || 'no issues logged'}`,
      );
    }
  }
  input.issues.forEach((issue, i) => {
    lines.push('', `Issue ${i + 1}: "${issue.text}"`);
    if (issue.similar.length) {
      lines.push('  Similar past repairs:');
      for (const c of issue.similar) {
        const extra = [
          c.fix ? `fixed by: ${c.fix}` : null,
          c.parts.length ? `parts: ${c.parts.join(', ')}` : null,
          c.hours === null ? null : `${c.hours} hours`,
        ].filter(Boolean);
        lines.push(
          `  - ${c.repairNumber} (${Math.round(c.similarity * 100)}% alike) ${c.problem}${extra.length ? ` | ${extra.join(' | ')}` : ''}`,
        );
      }
    }
    if (issue.base) {
      lines.push(
        `  Proven guide for this issue: ${issue.base.name}`,
        `  Symptoms: ${issue.base.symptoms}`,
        ...issue.base.steps.map((s, n) => `  Step ${n + 1}: ${s}`),
        `  Safety note: ${issue.base.safetyNote || 'none'}`,
        `  Answer with "notes" only: at most ${NOTE_LIMIT} short points about THIS truck that the guide does not already say, each at most ${NOTE_LENGTH} characters.`,
      );
    } else {
      lines.push(
        `  There is no proven guide. Answer with "causes" (at most ${CAUSE_LIMIT} likely causes), "parts" (at most ${PART_LIMIT} part names), "hours" and one "safetyNote".`,
      );
    }
    if (issue.flags.length) {
      lines.push(
        '  Earlier advice for this issue was flagged by a mechanic. Do not repeat it:',
        ...issue.flags.map(
          (f) => `  - ${f.reason}${f.note ? `: ${f.note}` : ''}`,
        ),
      );
    }
  });
  lines.push(
    '',
    'Answer in JSON as {"issues": [...]}, one entry per issue, with "issue" set to its number.',
    'Only mention a repair number that appears above. Say nothing you are not reasonably sure of.',
  );
  return lines.join('\n');
}

const REPAIR_NUMBER = /\bREP-\d{8}-[A-Z0-9]+\b/gi;

/** Every repair number the prompt showed. */
export function knownRepairNumbers(input: PromptInput): Set<string> {
  return new Set(
    [
      ...input.history.map((h) => h.repairNumber),
      ...input.issues.flatMap((i) => i.similar.map((c) => c.repairNumber)),
    ].map((n) => n.toUpperCase()),
  );
}

function namesUnknownRepair(texts: string[], known: Set<string>): boolean {
  return texts.some((text) =>
    (text.match(REPAIR_NUMBER) ?? []).some((n) => !known.has(n.toUpperCase())),
  );
}

function texts(value: unknown, limit: number, length: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter((v) => v.length > 0 && v.length <= length)
    .slice(0, limit);
}

/**
 * Gemini doesn't enforce lengths, so they are checked here. A reply of the wrong shape is a
 * provider error. A note or guess naming a repair number that was never shown is dropped.
 */
export function validateSuggestions(
  raw: unknown,
  input: PromptInput,
): IssueAnswer[] {
  const list = (raw as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(list)) {
    throw new AiProviderError('The reply had no list of issues');
  }
  const known = knownRepairNumbers(input);
  return input.issues.map((issue, i) => {
    const entry = (list as Record<string, unknown>[]).find(
      (e) => e?.issue === i + 1,
    );
    if (!entry) return null;
    if (issue.base) {
      return {
        notes: texts(entry.notes, Infinity, NOTE_LENGTH)
          .filter((note) => !namesUnknownRepair([note], known))
          .slice(0, NOTE_LIMIT),
      };
    }
    const causes = texts(entry.causes, CAUSE_LIMIT, TEXT_LENGTH);
    if (!causes.length) return null;
    const parts = texts(entry.parts, PART_LIMIT, 100);
    const [safetyNote = null] = texts([entry.safetyNote], 1, SAFETY_LENGTH);
    if (namesUnknownRepair([...causes, ...parts, safetyNote ?? ''], known)) {
      return null;
    }
    const hours =
      typeof entry.hours === 'number' && entry.hours > 0 && entry.hours <= 200
        ? entry.hours
        : null;
    return { guess: { causes, parts, hours, safetyNote } };
  });
}
