import { RepairPriority } from '@prisma/client';
import { AiProviderError } from '../ai-provider';

// Spec 0042, AC-20: Draft with AI. The pure parts: which issues feed it, the facts taken from the
// real tickets (never from AI), the prompt and the one rule on the reply.

export const DRAFT_SOURCES = 20;
export const OVERLAP = 0.5;

export type SourceIssue = {
  id: string;
  note: string;
  description: string;
  hoursSpent: number | null;
  ticketId: string;
  repairNumber: string;
  closedAt: Date | null;
};

/** The newest `DRAFT_SOURCES` by close date (a missing date counts oldest), then issue id. */
export function pickSources(issues: SourceIssue[]): SourceIssue[] {
  return [...issues]
    .sort(
      (a, b) =>
        (b.closedAt?.getTime() ?? 0) - (a.closedAt?.getTime() ?? 0) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, DRAFT_SOURCES);
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Median hours spent, in steps of 0.25 (the editor's rule), 0.25 to 200; null when none has any. */
export function draftHours(sources: SourceIssue[]): number | null {
  const m = median(
    sources.flatMap((s) =>
      s.hoursSpent && s.hoursSpent > 0 ? [s.hoursSpent] : [],
    ),
  );
  if (m === null) return null;
  return Math.min(200, Math.max(0.25, Math.round(m * 4) / 4));
}

/**
 * Parts on at least half of the source tickets (by description, ignoring case), with the median
 * quantity, most common first, at most 20 (AC-20).
 */
export function draftParts(
  rows: { ticketId: string; description: string; quantity: number }[],
  ticketCount: number,
): { name: string; quantity: number }[] {
  const byKey = new Map<
    string,
    { name: Map<string, number>; tickets: Set<string>; quantities: number[] }
  >();
  for (const r of rows) {
    const key = r.description.trim().toLowerCase();
    const g = byKey.get(key) ?? {
      name: new Map<string, number>(),
      tickets: new Set<string>(),
      quantities: [] as number[],
    };
    g.name.set(
      r.description.trim(),
      (g.name.get(r.description.trim()) ?? 0) + 1,
    );
    g.tickets.add(r.ticketId);
    g.quantities.push(r.quantity);
    byKey.set(key, g);
  }
  return [...byKey.values()]
    .filter((g) => g.tickets.size * 2 >= ticketCount)
    .sort((a, b) => b.tickets.size - a.tickets.size)
    .slice(0, 20)
    .map((g) => ({
      name: [...g.name.entries()].sort((a, b) => b[1] - a[1])[0][0],
      quantity: Math.min(
        99,
        Math.max(1, Math.round(median(g.quantities) ?? 1)),
      ),
    }))
    .filter((p) => p.name.length >= 2 && p.name.length <= 100);
}

/** How many of the requested sources an earlier draft shares, as a share of the requested. */
export function overlapShare(requested: string[], existing: string[]): number {
  if (!requested.length) return 0;
  const have = new Set(existing);
  return requested.filter((id) => have.has(id)).length / requested.length;
}

export type DraftCategory = { id: string; name: string };

export const DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    category: { type: 'integer' },
    priority: { type: 'string', enum: Object.values(RepairPriority) },
    symptoms: { type: 'string' },
    descriptionTemplate: { type: 'string' },
    safetyNote: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          notes: { type: 'array', items: { type: 'integer' } },
        },
        required: ['text', 'notes'],
      },
    },
  },
  required: ['name', 'category', 'priority', 'symptoms', 'steps'],
};

export function buildDraftPrompt(
  sources: SourceIssue[],
  categories: DraftCategory[],
): string {
  return [
    'You write a known fix (a repair guide) for a vehicle repair shop from what mechanics wrote about what fixed the same kind of problem.',
    'Use only the fix notes below. Never add a fact, part, number or cause that is not in them. Do not write part numbers or costs.',
    'Write: a short name (3 to 100 characters), the symptoms a driver or mechanic would see (10 to 1000 characters),',
    'an optional description template (up to 1000), an optional safety note (up to 500, only if the notes mention a risk),',
    'the system (pick one number from the list), a suggested priority (LOW, MEDIUM, HIGH or URGENT),',
    'and 1 to 20 fix steps, each 3 to 300 characters, in the order a mechanic would do them.',
    'For each step list the note numbers it came from.',
    'Answer JSON: {"name":..,"category":<number>,"priority":..,"symptoms":..,"descriptionTemplate":..,"safetyNote":..,"steps":[{"text":..,"notes":[<number>]}]}.',
    '',
    'Systems:',
    ...categories.map((c, i) => `${i + 1}. ${c.name}`),
    '',
    'Fix notes:',
    ...sources.map(
      (s, i) =>
        `Note ${i + 1} (problem: ${JSON.stringify(s.description)}): ${JSON.stringify(s.note)}`,
    ),
  ].join('\n');
}

export type DraftContent = {
  name: string;
  categoryId: string;
  suggestedPriority: RepairPriority;
  symptoms: string;
  descriptionTemplate: string | null;
  safetyNotes: string | null;
  steps: { text: string; sourceIssueIds: string[] }[];
};

const text = (v: unknown, min: number, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t.length >= min && t.length <= max ? t : null;
};
const optional = (v: unknown, max: number): string | null | undefined => {
  if (v == null || (typeof v === 'string' && !v.trim())) return null;
  const t = text(v, 1, max);
  return t === null ? undefined : t;
};

/** Throws AiProviderError on a reply the editor would reject, so nothing is created. */
export function validateDraft(
  raw: unknown,
  sources: SourceIssue[],
  categories: DraftCategory[],
): DraftContent {
  const r = (raw ?? {}) as Record<string, unknown>;
  const bad = (why: string) =>
    new AiProviderError(`The draft reply was not usable: ${why}`);
  const name = text(r.name, 3, 100);
  if (!name) throw bad('name');
  const symptoms = text(r.symptoms, 10, 1000);
  if (!symptoms) throw bad('symptoms');
  const category = categories[Number(r.category) - 1];
  if (!category) throw bad('system');
  const priority = Object.values(RepairPriority).find((p) => p === r.priority);
  if (!priority) throw bad('priority');
  const descriptionTemplate = optional(r.descriptionTemplate, 1000);
  const safetyNotes = optional(r.safetyNote, 500);
  if (descriptionTemplate === undefined || safetyNotes === undefined)
    throw bad('text too long');
  if (!Array.isArray(r.steps) || r.steps.length < 1 || r.steps.length > 20)
    throw bad('steps');
  const steps = (r.steps as Record<string, unknown>[]).map((s) => {
    const t = text(s?.text, 3, 300);
    if (!t) throw bad('step');
    const notes = Array.isArray(s.notes) ? (s.notes as unknown[]) : [];
    const ids = notes.flatMap((n) => {
      const src = sources[Number(n) - 1];
      return src ? [src.id] : [];
    });
    return { text: t, sourceIssueIds: [...new Set(ids)] };
  });
  return {
    name,
    categoryId: category.id,
    suggestedPriority: priority,
    symptoms,
    descriptionTemplate,
    safetyNotes,
    steps,
  };
}

/** A taken name gets " (draft 2)", " (draft 3)" and so on, inside the 100 character limit. */
export function draftName(base: string, attempt: number): string {
  if (attempt <= 1) return base;
  const suffix = ` (draft ${attempt})`;
  return base.slice(0, 100 - suffix.length).trimEnd() + suffix;
}

/** What `ai_drafts.step_sources` holds: each AI step's text with the issues it came from. */
export type StepSource = { text: string; issueIds: string[] };

export function storeStepSources(
  steps: { text: string; issueIds: string[] }[],
): StepSource[] {
  return steps.map((s) => ({ text: s.text, issueIds: s.issueIds }));
}

/**
 * The sources of each current step, matched by the step's text, so adding, removing or
 * reordering steps keeps every source on its own step. A step whose text was changed has
 * no sources: it is no longer what the AI wrote. Each stored step is used once.
 */
export function sourcesForSteps(
  stored: unknown,
  steps: { text: string }[],
): string[][] {
  const list = Array.isArray(stored) ? (stored as StepSource[]) : [];
  const used = new Set<number>();
  const norm = (t: string) => t.trim().replace(/\s+/g, ' ');
  return steps.map((step) => {
    const at = list.findIndex(
      (s, i) => !used.has(i) && norm(s.text) === norm(step.text),
    );
    if (at < 0) return [];
    used.add(at);
    return list[at].issueIds;
  });
}
