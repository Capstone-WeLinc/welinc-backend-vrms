import { createHash } from 'node:crypto';
import { Prisma, RepairStatus, StepOrigin } from '@prisma/client';

// Spec 0044 AC-29: steps changed on tickets, grouped by their normalised text across tickets.

export type ChangeKind = 'ADDED' | 'REWORDED';

export type StepChange = {
  entryId: string;
  ticketId: string;
  text: string;
  originalText: string | null;
  origin: StepOrigin;
  editedAt: Date | null;
  at: Date;
};

export type ChangeGroup = {
  entryId: string;
  kind: ChangeKind;
  textKey: string;
  /** A real spelling of the new text (the newest one), for display. */
  label: string;
  /** The step's text before its first edit; null for Added, or an old row with none. */
  was: string | null;
  tickets: number;
  lastAt: Date;
};

/** Trimmed, lowercased, inner spaces collapsed. */
export const normalise = (text: string) =>
  text.trim().toLowerCase().replace(/\s+/g, ' ');

export function groupKey(
  kind: ChangeKind,
  text: string,
  original: string | null,
) {
  return createHash('sha256')
    .update(`${kind}|${original ? normalise(original) : ''}|${normalise(text)}`)
    .digest('hex');
}

/** Pure grouping of step rows; a reworded copy with no original groups by its new text alone. */
export function groupChanges(rows: StepChange[]): ChangeGroup[] {
  const groups = new Map<string, ChangeGroup & { ids: Set<string> }>();
  for (const r of rows) {
    const reworded = r.origin === StepOrigin.KNOWN_FIX && r.editedAt !== null;
    if (r.origin === StepOrigin.KNOWN_FIX && !reworded) continue;
    const kind: ChangeKind = reworded ? 'REWORDED' : 'ADDED';
    const was = reworded ? r.originalText : null;
    const key = groupKey(kind, r.text, was);
    const id = `${r.entryId}|${key}`;
    const g = groups.get(id) ?? {
      entryId: r.entryId,
      kind,
      textKey: key,
      label: r.text.trim(),
      was,
      tickets: 0,
      lastAt: r.at,
      ids: new Set<string>(),
    };
    g.ids.add(r.ticketId);
    g.tickets = g.ids.size;
    if (r.at > g.lastAt) {
      g.lastAt = r.at;
      g.label = r.text.trim();
    }
    groups.set(id, g);
  }
  return [...groups.values()].map((g) => ({
    entryId: g.entryId,
    kind: g.kind,
    textKey: g.textKey,
    label: g.label,
    was: g.was,
    tickets: g.tickets,
    lastAt: g.lastAt,
  }));
}

export async function loadStepChanges(
  db: Prisma.TransactionClient,
  entryIds: string[] | null,
): Promise<StepChange[]> {
  const rows = await db.repairIssueStep.findMany({
    where: {
      OR: [{ origin: StepOrigin.ADDED }, { editedAt: { not: null } }],
      repairIssue: {
        knowledgeEntryId: entryIds ? { in: entryIds } : { not: null },
        repairTicket: { repairStatus: { not: RepairStatus.CANCELLED } },
      },
    },
    select: {
      text: true,
      originalText: true,
      origin: true,
      editedAt: true,
      repairIssue: {
        select: {
          knowledgeEntryId: true,
          repairTicketId: true,
          createdAt: true,
        },
      },
    },
  });
  return rows.map((r) => ({
    entryId: r.repairIssue.knowledgeEntryId!,
    ticketId: r.repairIssue.repairTicketId,
    text: r.text,
    originalText: r.originalText,
    origin: r.origin,
    editedAt: r.editedAt,
    at: r.editedAt ?? r.repairIssue.createdAt,
  }));
}

/** Groups for these guides with their decisions removed (a decided group never returns). */
export async function openChangeGroups(
  db: Prisma.TransactionClient,
  entryIds: string[] | null,
  minTickets: number,
) {
  const [rows, decisions] = await Promise.all([
    loadStepChanges(db, entryIds),
    db.knowledgeTicketChangeDecision.findMany({
      where: entryIds ? { entryId: { in: entryIds } } : {},
      select: { entryId: true, kind: true, textKey: true },
    }),
  ]);
  const decided = new Set(
    decisions.map((d) => `${d.entryId}|${d.kind}|${d.textKey}`),
  );
  const all = groupChanges(rows);
  return {
    all,
    open: all.filter(
      (g) =>
        g.tickets >= minTickets &&
        !decided.has(`${g.entryId}|${g.kind}|${g.textKey}`),
    ),
    decided,
  };
}

/**
 * Add to next version: an Added group goes at the end; a Reworded group replaces the step whose
 * normalised text equals its original. Returns the new steps, where the step is, and whether the
 * original could not be found.
 */
export function applyChange(
  steps: string[],
  group: Pick<ChangeGroup, 'kind' | 'label' | 'was'>,
) {
  const next = [...steps];
  if (group.kind === 'REWORDED' && group.was) {
    const at = next.findIndex((s) => normalise(s) === normalise(group.was!));
    if (at >= 0) {
      next[at] = group.label;
      return { steps: next, index: at, appendedFallback: false };
    }
    next.push(group.label);
    return { steps: next, index: next.length - 1, appendedFallback: true };
  }
  next.push(group.label);
  return {
    steps: next,
    index: next.length - 1,
    appendedFallback: group.kind === 'REWORDED',
  };
}
