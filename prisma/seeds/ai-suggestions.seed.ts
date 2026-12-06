import {
  AiTrigger,
  FixFeedbackReason,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { inputHash } from '../../src/modules/ai/suggestions/suggestion-rules';
import { noteHash } from '../../src/modules/ai/tidy/tidy-rules';
import { refreshSearch } from '../../src/modules/knowledge/knowledge-content';
import { withoutSystemPrefix } from '../../src/modules/knowledge/knowledge-grouping';
import { isFinished } from '../../src/modules/vrms/ticket-statuses';
import { PROBLEMS, type Problem } from './catalog';
import { between, chance, DAY, HOUR, int, pick, shuffle, uuid } from './random';
import { CHIEF, seedActor } from './shared-ids';

// Spec 0042, "Seed data": suggestions on the tickets of the last 90 days (the AI's go live in the
// story), accepts and AI offers, flags, repeat links by meaning, fix note tidies, two AI drafts
// and the call log. No AI call is made. It runs after the known fix seed with the draws after it,
// so nothing before it moves.

const WINDOW = 90 * DAY;
const MINUTE = 60_000;

const env = process.env;
const ollama = env['AI_PROVIDER'] === 'ollama';
/** The names a real run stores (src/config/env.ts defaults), so seeded rows do not read as stale. */
const MODEL = ollama
  ? env['OLLAMA_MODEL']?.trim() || 'llama3.2'
  : env['GEMINI_MODEL']?.trim() || 'gemini-3.5-flash-lite';
const EMBED_MODEL = ollama
  ? env['OLLAMA_EMBED_MODEL']?.trim() || 'nomic-embed-text'
  : env['GEMINI_EMBED_MODEL']?.trim() || 'gemini-embedding-2';

const FLAG_SHARES: [FixFeedbackReason, number][] = [
  ['TOO_VAGUE', 0.4],
  ['WRONG_PARTS', 0.25],
  ['WRONG_PROBLEM', 0.2],
  ['OTHER', 0.1],
  ['UNSAFE', 0.05],
];
const FLAG_NOTES: Record<string, string[]> = {
  TOO_VAGUE: ['Does not say what to check first.'],
  WRONG_PARTS: ['These parts do not fit this truck model.'],
  WRONG_PROBLEM: ['This is a different fault from what the driver reported.'],
  OTHER: ['Skips the test we always do before replacing anything.'],
  UNSAFE: ['Tells us to work under the truck without saying to use stands.'],
};

/** The problem a seeded issue came from: its description is "[Category] root cause: report". */
function problemOf(description: string): Problem | undefined {
  const text = withoutSystemPrefix(description);
  return PROBLEMS.find((p) =>
    p.reports.some((report) => text.endsWith(report)),
  );
}

/** How a mechanic types the same note in a hurry; digits and codes are untouched. */
export function rough(note: string): string {
  return note
    .replace(/\.$/, '')
    .replace(/\b(the|a|an) /gi, '')
    .replace(/\band\b/gi, '&')
    .toLowerCase();
}

/** The share counts of `total`, at least one of each reason when there is room. */
function flagReasons(total: number): FixFeedbackReason[] {
  return FLAG_SHARES.flatMap(([reason, share]) =>
    Array<FixFeedbackReason>(Math.max(1, Math.round(total * share))).fill(
      reason,
    ),
  );
}

const loadIssues = (prisma: PrismaClient) =>
  prisma.repairIssue.findMany({
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      description: true,
      categoryId: true,
      knowledgeEntryId: true,
      resolutionNote: true,
      repeatOfIssueId: true,
      createdAt: true,
      repairTicket: {
        select: {
          id: true,
          vehicleId: true,
          repairStatus: true,
          createdAt: true,
          workStartedAt: true,
          closedAt: true,
          verifiedByUserId: true,
          verifiedByName: true,
          assignments: {
            orderBy: { assignedAt: 'asc' },
            select: {
              mechanic: { select: { authUserId: true, name: true } },
            },
          },
        },
      },
    },
  });
type Issue = Awaited<ReturnType<typeof loadIssues>>[number];

type Call = Prisma.AiCallCreateManyInput;
const call = (
  feature: Call['feature'],
  at: number,
  trigger: AiTrigger = 'BACKGROUND',
  userId: string | null = null,
  result: Call['result'] = 'OK',
): Call => ({
  id: uuid(),
  feature,
  trigger,
  userId,
  model: feature === 'EMBED' || feature === 'SEARCH' ? EMBED_MODEL : MODEL,
  result,
  latencyMs:
    feature === 'EMBED' || feature === 'SEARCH'
      ? int(150, 700)
      : int(1800, 6500),
  createdAt: new Date(at),
});

export async function seedAiSuggestions(prisma: PrismaClient, now: number) {
  console.log('Seeding AI suggestions, flags, tidies and drafts...');
  const issues = await loadIssues(prisma);
  const entries = await prisma.knowledgeEntry.findMany({
    where: { status: 'ACTIVE', version: { not: null } },
    select: { id: true, name: true, version: true },
  });
  const entryById = new Map(entries.map((e) => [e.id, e]));
  // A catalog problem's own fix, by the entry name the catalog gave it
  const entryOfProblem = new Map(
    PROBLEMS.flatMap((p) => {
      const e = entries.find((x) => x.name === p.entry?.name);
      return e ? [[p.key, e] as const] : [];
    }),
  );
  const recent = issues.filter(
    (i) => +i.repairTicket.createdAt >= now - WINDOW,
  );

  const calls: Call[] = [];
  const suggestions: Prisma.AiIssueSuggestionCreateManyInput[] = [];
  const offers: {
    issueId: string;
    entryId: string;
    version: number | null;
    accepted: boolean;
    outcome: 'PICKED' | 'SKIPPED' | 'PENDING' | 'VOID';
    at: number;
  }[] = [];
  const ticketSeen = new Set<string>();

  for (const issue of recent) {
    const t = issue.repairTicket;
    const problem = problemOf(issue.description);
    const linked = issue.knowledgeEntryId
      ? entryById.get(issue.knowledgeEntryId)
      : undefined;
    // A linked fix that is no longer active stays out: the story then shows a guess
    const entry =
      linked ??
      (issue.knowledgeEntryId || !problem
        ? undefined
        : entryOfProblem.get(problem.key));
    const mechanic = t.assignments[0]?.mechanic;
    const manual = !!mechanic && chance(0.08);
    const at = Math.min(+issue.createdAt + int(1, 5) * MINUTE, now - MINUTE);
    const matchBy = !entry
      ? null
      : linked && chance(0.15)
        ? ('LINKED' as const)
        : ('MEANING' as const);
    const failed = chance(0.02);
    const causes = problem ? shuffle(problem.rootCauses).slice(0, 2) : [];
    // A known fix gets AI notes about half the time; a guess always has its causes
    const notes =
      !failed && entry && problem && chance(0.5)
        ? [`Check for this first: ${pick(problem.rootCauses).toLowerCase()}.`]
        : [];
    const guess =
      !failed && !entry && problem
        ? {
            causes,
            parts: problem.parts.slice(0, 3).map((p) => ({
              partName: p.name,
              estCostPhp: Math.round((p.price[0] + p.price[1]) / 2),
            })),
            hours:
              Math.round(
                ((problem.laborHours[0] + problem.laborHours[1]) / 2) * 4,
              ) / 4,
            safetyNote:
              'Park on level ground with the wheels chocked before work.',
          }
        : null;
    const workFrom = +(t.workStartedAt ?? now);
    const shownAt =
      matchBy === 'MEANING' && chance(0.9)
        ? Math.min(at + between(0.1, 0.8) * Math.max(workFrom - at, HOUR), now)
        : null;
    const accepted =
      shownAt !== null &&
      !!linked &&
      !!mechanic &&
      !!t.workStartedAt &&
      chance(0.6);
    const acceptedAt = accepted
      ? Math.min(
          Math.max(
            shownAt + 5 * MINUTE,
            +t.workStartedAt! + int(0, 40) * MINUTE,
          ),
          now,
        )
      : null;
    suggestions.push({
      id: uuid(),
      repairIssueId: issue.id,
      repairTicketId: t.id,
      kind: entry ? 'KNOWN_FIX' : 'AI_GUESS',
      knowledgeEntryId: entry?.id ?? null,
      baseEntryVersion: entry?.version ?? null,
      matchScore:
        matchBy === 'MEANING'
          ? Math.round(between(0.76, 0.95) * 100) / 100
          : null,
      matchBy,
      notes,
      guess: guess ?? Prisma.DbNull,
      aiStatus: failed || (!entry && !guess) ? 'FAILED' : 'READY',
      inputHash: inputHash(issue.description),
      embedModel: EMBED_MODEL,
      model: failed ? null : MODEL,
      trigger: manual ? 'MANUAL' : 'BACKGROUND',
      requestedByUserId: manual ? mechanic.authUserId : null,
      latencyMs: int(1800, 6500),
      shownAt: shownAt === null ? null : new Date(shownAt),
      acceptedAt: acceptedAt === null ? null : new Date(acceptedAt),
      acceptedByUserId: accepted ? mechanic.authUserId : null,
      acceptedByName: accepted ? mechanic.name : null,
      createdAt: new Date(at),
    });
    if (entry && shownAt !== null) {
      offers.push({
        issueId: issue.id,
        entryId: entry.id,
        version: entry.version,
        accepted,
        outcome: accepted
          ? 'PICKED'
          : t.repairStatus === 'CANCELLED'
            ? 'VOID'
            : isFinished(t.repairStatus)
              ? 'SKIPPED'
              : 'PENDING',
        at: shownAt,
      });
    }
    if (!ticketSeen.has(t.id)) {
      ticketSeen.add(t.id);
      const by = manual ? mechanic.authUserId : null;
      calls.push(call('EMBED', at - 30_000));
      calls.push(
        call(
          'SUGGEST',
          at,
          manual ? 'MANUAL' : 'BACKGROUND',
          by,
          failed ? 'FAILED' : 'OK',
        ),
      );
    }
  }

  // ── Flags (AC-26, AC-27) ──────────────────────────────────────────────
  const flags: Prisma.AiFlagCreateManyInput[] = [];
  const hiddenIssues: { id: string; at: Date }[] = [];
  const issueById = new Map(issues.map((i) => [i.id, i]));
  const withAi = suggestions.filter(
    (s) =>
      s.aiStatus === 'READY' &&
      (s.guess !== Prisma.DbNull || (s.notes as string[]).length > 0) &&
      issueById.get(s.repairIssueId)!.repairTicket.assignments.length > 0,
  );
  const reasons = flagReasons(Math.round(withAi.length * 0.03));
  // Newest first, so the open flags are the recent ones
  const flagged = shuffle(withAi)
    .slice(0, reasons.length + 1)
    .sort((a, b) => +b.createdAt! - +a.createdAt!);
  const open = flagged.filter(
    (s) =>
      !isFinished(issueById.get(s.repairIssueId)!.repairTicket.repairStatus),
  );
  // Two Unsafe flags: one still open on an open ticket when there is one, one already kept
  const unsafeOpen = open[0] ?? flagged[0];
  const unsafeKept = flagged.filter((s) => s !== unsafeOpen).at(-1);
  const rest = reasons.filter((r) => r !== 'UNSAFE');
  const addFlag = (
    s: Prisma.AiIssueSuggestionCreateManyInput,
    reason: FixFeedbackReason,
    status: 'OPEN' | 'KEPT' | 'HIDDEN',
  ) => {
    const mechanic = issueById.get(s.repairIssueId)!.repairTicket.assignments[0]
      .mechanic;
    const at = Math.min(+s.createdAt! + between(1, 30) * HOUR, now - MINUTE);
    const resolved =
      status === 'OPEN' ? null : Math.min(at + between(3, 48) * HOUR, now);
    flags.push({
      id: uuid(),
      suggestionId: s.id!,
      userId: mechanic.authUserId,
      userName: mechanic.name,
      reason,
      note:
        reason === 'OTHER' || reason === 'UNSAFE' || chance(0.3)
          ? FLAG_NOTES[reason][0]
          : null,
      status,
      resolvedByUserId: resolved ? CHIEF.id : null,
      resolvedByName: resolved ? CHIEF.name : null,
      resolvedAt: resolved ? new Date(resolved) : null,
      createdAt: new Date(at),
      updatedAt: new Date(resolved ?? at),
    });
    if (status === 'HIDDEN') s.hiddenAt = new Date(resolved!);
  };
  if (unsafeOpen) {
    addFlag(unsafeOpen, 'UNSAFE', 'OPEN');
    hiddenIssues.push({
      id: unsafeOpen.repairIssueId,
      at: flags.at(-1)!.createdAt as Date,
    });
    // The later suggestion of the same issue, hidden with it: the flagged one is history
    suggestions.push({
      ...unsafeOpen,
      id: uuid(),
      createdAt: new Date(Math.min(+unsafeOpen.createdAt! + 2 * DAY, now)),
      shownAt: null,
      acceptedAt: null,
      acceptedByUserId: null,
      acceptedByName: null,
    });
    unsafeOpen.isCurrent = false;
  }
  if (unsafeKept) addFlag(unsafeKept, 'UNSAFE', 'KEPT');
  flagged
    .filter((s) => s !== unsafeOpen && s !== unsafeKept)
    .slice(0, rest.length)
    .forEach((s, i) =>
      addFlag(
        s,
        rest[i],
        +s.createdAt! > now - 14 * DAY
          ? 'OPEN'
          : chance(0.6)
            ? 'KEPT'
            : 'HIDDEN',
      ),
    );

  await prisma.aiIssueSuggestion.createMany({ data: suggestions });
  await prisma.aiFlag.createMany({ data: flags });
  for (const h of hiddenIssues) {
    await prisma.repairIssue.update({
      where: { id: h.id },
      data: { aiHiddenAt: h.at },
    });
  }

  // ── AI offers onto the known fix rows (its skip rule reads them) ──────
  for (const o of offers) {
    const shown = new Date(o.at);
    const resolvedAt =
      o.outcome === 'PENDING' ? null : new Date(o.at + int(5, 90) * MINUTE);
    const ai = {
      source: 'AI' as const,
      surface: 'AI_SUGGESTION' as const,
      outcome: o.outcome,
      shownAt: shown,
      resolvedAt,
    };
    await prisma.knowledgeOffer.upsert({
      where: {
        repairIssueId_entryId: { repairIssueId: o.issueId, entryId: o.entryId },
      },
      create: {
        id: uuid(),
        repairIssueId: o.issueId,
        entryId: o.entryId,
        entryVersion: o.version,
        rank: 1,
        ...ai,
      },
      // Only an accept moves a seeded row; otherwise it was picked or skipped elsewhere
      update: o.accepted ? ai : {},
    });
  }

  const repeats = await seedMeaningRepeats(prisma, issues, now);
  const tidied = await seedTidies(prisma, issues, now, calls);
  const drafts = await seedDrafts(prisma, now, calls);

  // ── Hints and search calls for the last 30 days of tickets ────────────
  const lately = [
    ...new Map(
      issues
        .filter((i) => +i.repairTicket.createdAt >= now - 30 * DAY)
        .map((i) => [i.repairTicket.id, i.repairTicket]),
    ).values(),
  ];
  for (const t of lately) {
    const at = +t.createdAt;
    for (let n = 0, total = int(6, 10); n < total; n++) {
      calls.push(call('HINTS', at - int(1, 6) * MINUTE, 'MANUAL', null, 'OK'));
    }
    if (chance(0.4)) {
      calls.push(
        call('SEARCH', Math.min(at + int(1, 20) * HOUR, now), 'MANUAL'),
      );
    }
  }
  // Under 3% failed, as a healthy provider
  for (const c of calls) {
    if (c.result === 'OK' && chance(0.008)) c.result = 'FAILED';
  }
  await prisma.aiCall.createMany({ data: calls });

  console.log(
    `  ${suggestions.length} suggestions, ${flags.length} flags, ${repeats} repeat links by meaning, ` +
      `${tidied} tidied notes, ${drafts} AI drafts, ${calls.length} logged calls\n`,
  );
}

/** A few repeats matched by meaning: same truck, same catalog problem, said differently, in 30 days. */
async function seedMeaningRepeats(
  prisma: PrismaClient,
  issues: Issue[],
  now: number,
) {
  let made = 0;
  for (const issue of issues) {
    if (made >= 5) break;
    const t = issue.repairTicket;
    // A word link may already be there: the meaning step replaces it with its own score
    if (+t.createdAt < now - WINDOW) continue;
    const problem = problemOf(issue.description);
    if (!problem) continue;
    const earlier = issues.findLast(
      (c) =>
        c.repairTicket.id !== t.id &&
        c.repairTicket.vehicleId === t.vehicleId &&
        c.repairTicket.repairStatus === 'CLOSED' &&
        c.repairTicket.closedAt !== null &&
        +c.repairTicket.closedAt <= +issue.createdAt &&
        +c.repairTicket.closedAt >= +issue.createdAt - 30 * DAY &&
        c.description !== issue.description &&
        problemOf(c.description)?.key === problem.key,
    );
    if (!earlier) continue;
    await prisma.repairIssue.update({
      where: { id: issue.id },
      data: {
        repeatOfIssueId: earlier.id,
        repeatMatch: Math.round(between(0.86, 0.94) * 100) / 100,
      },
    });
    made++;
  }
  return made;
}

/**
 * Closed in the window: 55% Used, 15% Edited, 25% Original kept, 5% couldn't tidy. For
 * verification: Ready, with one still Waiting. Older closed notes read as the backfill left them.
 */
async function seedTidies(
  prisma: PrismaClient,
  issues: Issue[],
  now: number,
  calls: Call[],
) {
  let waiting = false;
  let count = 0;
  const ticketCalls = new Set<string>();
  for (const issue of issues) {
    const note = issue.resolutionNote?.trim();
    const t = issue.repairTicket;
    if (!note) continue;
    const inWindow = +t.createdAt >= now - WINDOW;
    const closed = t.repairStatus === 'CLOSED';
    if (!closed && t.repairStatus !== 'FOR_VERIFICATION') continue;
    const checkedBy = {
      fixNoteCheckedById: t.verifiedByUserId,
      fixNoteCheckedByName: t.verifiedByName,
      fixNoteCheckedAt: t.closedAt,
    };
    if (!inWindow) {
      if (!closed) continue;
      await prisma.repairIssue.update({
        where: { id: issue.id },
        data: {
          fixNoteTidyState: 'ORIGINAL_KEPT',
          fixNoteChecked: note,
          fixNoteCheckedByName: 'System',
          fixNoteCheckedAt: t.closedAt,
        },
      });
      continue;
    }
    const roll = between(0, 1);
    const typed = rough(note);
    let data: Prisma.RepairIssueUpdateInput;
    if (!closed) {
      const state = waiting ? 'READY' : 'WAITING';
      waiting = true;
      data = {
        resolutionNote: typed,
        fixNoteTidyHash: noteHash(typed),
        fixNoteTidyState: state,
        fixNoteTidy: state === 'READY' ? note : null,
      };
    } else if (roll < 0.7) {
      data = {
        resolutionNote: typed,
        fixNoteTidyHash: noteHash(typed),
        fixNoteTidy: note,
        fixNoteTidyState: roll < 0.55 ? 'USED' : 'EDITED',
        fixNoteChecked: roll < 0.55 ? note : `${note} Road tested after.`,
        ...checkedBy,
      };
    } else {
      data = {
        fixNoteTidyHash: noteHash(note),
        fixNoteTidy: roll < 0.95 ? note : null,
        fixNoteTidyState: roll < 0.95 ? 'ORIGINAL_KEPT' : 'FAILED',
        fixNoteChecked: note,
        ...checkedBy,
      };
    }
    await prisma.repairIssue.update({ where: { id: issue.id }, data });
    count++;
    if (!ticketCalls.has(t.id)) {
      ticketCalls.add(t.id);
      calls.push(call('TIDY', Math.min(+(t.closedAt ?? now) - HOUR, now)));
    }
  }
  return count;
}

/** Two never published guides from the biggest recurring problems that have checked notes. */
async function seedDrafts(prisma: PrismaClient, now: number, calls: Call[]) {
  const rows = await prisma.repairIssue.findMany({
    where: {
      knowledgeEntryId: null,
      fixNoteChecked: { not: null },
      categoryId: { not: null },
      repairTicket: { repairStatus: 'CLOSED' },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    select: {
      id: true,
      description: true,
      categoryId: true,
      fixNoteChecked: true,
    },
  });
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = problemOf(r.description)?.key;
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const biggest = [...groups.entries()]
    .filter(([, g]) => g.length >= 3)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 2);
  const made: string[] = [];
  for (const [key, group] of biggest) {
    const problem = PROBLEMS.find((p) => p.key === key)!;
    const sources = group.slice(0, 20);
    const name = problem.rootCauses[0].slice(0, 100);
    if (
      await prisma.knowledgeEntry.count({
        where: { nameKey: name.toLowerCase() },
      })
    )
      continue;
    const at = new Date(now - int(1, 6) * DAY);
    const steps = [...new Set(sources.map((s) => s.fixNoteChecked!))].slice(
      0,
      6,
    );
    const entry = await prisma.knowledgeEntry.create({
      data: {
        id: uuid(),
        name,
        nameKey: name.toLowerCase(),
        categoryId: sources[0].categoryId!,
        status: 'DRAFT',
        symptoms: problem.reports.join(' ').slice(0, 1000),
        suggestedPriority: problem.priority,
        createdByEmail: CHIEF.email,
        updatedByEmail: CHIEF.email,
        createdAt: at,
        steps: {
          create: steps.map((text, i) => ({
            position: i + 1,
            text: text.slice(0, 300),
          })),
        },
      },
    });
    await prisma.aiDraft.create({
      data: {
        id: uuid(),
        knowledgeEntryId: entry.id,
        sourceIssueIds: sources.map((s) => s.id),
        totalWithNotes: group.length,
        // Same shape as DraftsService writes: each step's text with its source issues
        stepSources: steps.map((text) => ({
          text,
          issueIds: sources
            .filter((s) => s.fixNoteChecked === text)
            .map((s) => s.id),
        })),
        model: MODEL,
        createdByUserId: CHIEF.id,
        createdByEmail: CHIEF.email,
        createdAt: at,
      },
    });
    await prisma.knowledgeEntryChange.create({
      data: {
        entryId: entry.id,
        ...seedActor(CHIEF.email),
        action: 'ENTRY_CREATED',
        changes: [{ field: 'note', before: null, after: 'Drafted with AI' }],
        createdAt: at,
      },
    });
    made.push(entry.id);
    calls.push(call('DRAFT', +at, 'MANUAL', CHIEF.id));
  }
  if (made.length) await refreshSearch(prisma, made);
  return made.length;
}
