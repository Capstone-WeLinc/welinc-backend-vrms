import { fixNoteView } from './fix-note-tidy';
import { issueReview } from './issue-reviews';
import { BadRequestException } from '@nestjs/common';
import { FixFeedbackReason, Prisma, RepairStatus } from '@prisma/client';

// Spec 0007, AC-27 to AC-31: what a ticket's issues carry from the knowledge base, and the
// "What fixed it" rules on the move to For verification. Pure, so the rules test without a database.

/** Link, relink and unlink only while a ticket is Assigned or In progress (State transitions). */
export const LINKABLE_STATUSES: RepairStatus[] = [
  RepairStatus.ASSIGNED,
  RepairStatus.IN_PROGRESS,
];

export const STALE_TICKET =
  'This ticket has been updated by another user. Please reload the page to see the latest changes.';

/** The issue relations formatTicket reads. */
export const issueInclude = {
  // Spec 0024, AC-4: the detail page's issue numbers, the title's first issue and #issue-N
  // links read this order, so a tie on createdAt falls back to the id
  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  include: {
    category: { select: { name: true } },
    knowledgeEntry: {
      select: {
        id: true,
        name: true,
        // Spec 0019, AC-15: a system change clears a known fix from another category
        categoryId: true,
        status: true,
        safetyNotes: true,
        estimatedHours: true,
        parts: { orderBy: { position: 'asc' }, select: { name: true } },
      },
    },
    steps: { orderBy: { position: 'asc' } },
    // Spec 0044 AC-49: the Repeat repair badge links the earlier ticket
    repeatOf: {
      select: {
        id: true,
        repairTicketId: true,
        repairTicket: {
          select: {
            repairNumber: true,
            closedAt: true,
            // Spec 0046, Coverage: whether the caller may open it
            garageId: true,
            assignments: {
              select: { mechanic: { select: { authUserId: true } } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.RepairTicket$issuesArgs;

type IssueRow = Prisma.RepairIssueGetPayload<{
  include: (typeof issueInclude)['include'];
}>;

/** Spec 0046: the earlier ticket of a repeat, as the read check needs it. */
export type EarlierTicket = {
  id: string;
  garageId: string;
  assignments: { mechanic: { authUserId: string } }[];
};

const num = (value: Prisma.Decimal | null) =>
  value == null ? null : Number(value);

/** One issue as formatTicket sends it. typicalHours is the entry's median, null under MIN_SAMPLES. */
export function formatIssue(
  issue: IssueRow,
  typicalHours: Map<string, number | null>,
  canOpen: (ticket: EarlierTicket) => boolean = () => true,
) {
  const entry = issue.knowledgeEntry;
  return {
    id: issue.id,
    description: issue.description,
    categoryId: issue.categoryId,
    categoryName: issue.category?.name ?? null,
    knowledgeEntry: entry
      ? {
          id: entry.id,
          name: entry.name,
          categoryId: entry.categoryId,
          status: entry.status,
          safetyNotes: entry.safetyNotes,
          parts: entry.parts.map((p) => p.name),
          typicalHours: typicalHours.get(entry.id) ?? null,
          estimatedHours: num(entry.estimatedHours),
        }
      : null,
    // Spec 0023, AC-12: the checklist lock the Edit steps dialog sends back
    checklistVersion: issue.checklistVersion,
    steps: issue.steps.map((s) => ({
      id: s.id,
      position: s.position,
      text: s.text,
      checkedAt: s.checkedAt,
      checkedByEmail: s.checkedByEmail,
      // Spec 0023, AC-13: the Added and Edited tags
      origin: s.origin,
      editedAt: s.editedAt,
    })),
    repeatOf: issue.repeatOf
      ? {
          issueId: issue.repeatOf.id,
          ticketId: issue.repeatOf.repairTicketId,
          repairNumber: issue.repeatOf.repairTicket.repairNumber,
          closedAt: issue.repeatOf.repairTicket.closedAt,
          byMeaning: issue.repeatMatch != null,
          // Spec 0046, Coverage: matching looks at every garage; an earlier ticket the caller
          // can't read shows as plain text
          canOpen: canOpen({
            ...issue.repeatOf.repairTicket,
            id: issue.repeatOf.repairTicketId,
          }),
        }
      : null,
    resolutionNote: issue.resolutionNote,
    hoursSpent: num(issue.hoursSpent),
    // Spec 0039, AC-24: this issue's share of the logged time at the last send
    loggedHours: num(issue.loggedHours),
    followedKnownFix: issue.followedKnownFix,
    resolvedAt: issue.resolvedAt,
    // Spec 0035 child 0002: the verifier's check, kept in every status for the record
    review: issueReview(issue),
    // Spec 0042, AC-22: the note, its tidy and the check
    fixNote: fixNoteView(issue),
  };
}

export type ResolutionInput = {
  issueId: string;
  resolutionNote?: string;
  hoursSpent?: number;
  followedKnownFix?: boolean;
  // Spec 0044 AC-33
  notFollowedReason?: FixFeedbackReason;
};

type TicketIssue = {
  id: string;
  description: string;
  knowledgeEntryId: string | null;
};

const short = (text: string) =>
  text.length > 60 ? `${text.slice(0, 57)}...` : text;

/**
 * AC-31: moving In progress to For verification needs one resolution per issue, and a 5 to 500
 * character note for every unlinked issue. Returns the resolutions by issue id.
 */
export function checkResolutions(
  issues: TicketIssue[],
  resolutions: ResolutionInput[] | undefined,
): Map<string, ResolutionInput> {
  const byId = new Map((resolutions ?? []).map((r) => [r.issueId, r]));
  const onTicket = new Set(issues.map((i) => i.id));
  if ([...byId.keys()].some((id) => !onTicket.has(id))) {
    throw new BadRequestException(
      'A resolution names an issue that is not on this ticket.',
    );
  }

  const missing = issues.filter((i) => !byId.has(i.id));
  if (missing.length > 0) {
    throw new BadRequestException(
      `Add what fixed each issue. Missing: ${missing.map((i) => short(i.description)).join('; ')}`,
    );
  }

  const noNote = issues.filter((i) => {
    const note = byId.get(i.id)?.resolutionNote?.trim() ?? '';
    return !i.knowledgeEntryId && (note.length < 5 || note.length > 500);
  });
  if (noNote.length > 0) {
    throw new BadRequestException(
      `Add what fixed it (5 to 500 characters) for: ${noNote.map((i) => short(i.description)).join('; ')}`,
    );
  }
  return byId;
}

/** The fields one resolution writes onto its issue. */
export function resolutionData(
  resolution: ResolutionInput,
  linked: boolean,
  now: Date,
) {
  const note = resolution.resolutionNote?.trim();
  return {
    resolutionNote: note ? note : null,
    hoursSpent: resolution.hoursSpent ?? null,
    followedKnownFix: linked ? (resolution.followedKnownFix ?? true) : null,
    resolvedAt: now,
  };
}
