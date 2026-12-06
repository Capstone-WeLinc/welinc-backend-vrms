import { Prisma } from '@prisma/client';
import { enqueueAiJobs } from '../ai/jobs/ai-job-queue';
import { noteHash } from '../ai/tidy/tidy-rules';

// Spec 0042, AC-21, AC-23 and AC-24: what a status move does to each issue's "What fixed it" tidy
// and check, inside the move's transaction. The note itself (resolutionNote) never changes here.

/** The columns of an issue with no note: no tidy, no check. */
const NO_TIDY = {
  fixNoteTidy: null,
  fixNoteTidyState: 'NONE',
  fixNoteTidyHash: null,
  fixNoteChecked: null,
  fixNoteCheckedById: null,
  fixNoteCheckedByName: null,
  fixNoteCheckedAt: null,
} satisfies Prisma.RepairIssueUpdateManyMutationInput;

/**
 * Send for verification, first time or again: an issue whose note differs from the one the tidy
 * was made for starts over (tidy cleared, check cleared, state WAITING and a TIDY job when `tidyOn`);
 * an unchanged note keeps both. A note cleared to empty resets the issue to NONE (AC-24).
 */
export async function markTidyOnSend(
  tx: Prisma.TransactionClient,
  ticketId: string,
  tidyOn: boolean,
): Promise<void> {
  const issues = await tx.repairIssue.findMany({
    where: { repairTicketId: ticketId },
    select: {
      id: true,
      resolutionNote: true,
      fixNoteTidyHash: true,
      fixNoteTidyState: true,
      fixNoteChecked: true,
    },
  });
  let queued = false;
  for (const issue of issues) {
    const note = issue.resolutionNote?.trim() || null;
    if (!note) {
      if (
        issue.fixNoteTidyHash ||
        issue.fixNoteChecked ||
        issue.fixNoteTidyState !== 'NONE'
      ) {
        await tx.repairIssue.update({ where: { id: issue.id }, data: NO_TIDY });
      }
      continue;
    }
    const hash = noteHash(note);
    if (hash === issue.fixNoteTidyHash) continue;
    await tx.repairIssue.update({
      where: { id: issue.id },
      data: {
        ...NO_TIDY,
        fixNoteTidyHash: hash,
        fixNoteTidyState: tidyOn ? 'WAITING' : 'NONE',
      },
    });
    queued ||= tidyOn;
  }
  if (queued) await enqueueAiJobs(tx, 'TIDY', [ticketId]);
}

/**
 * Closing, by any path: every issue with a note but no pick is filled as "Original kept", the
 * checker System (AC-23). The checked text is the note as written.
 */
export async function fillOriginalOnClose(
  tx: Prisma.TransactionClient,
  ticketId: string,
  now: Date,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE repair_issues
    SET fix_note_checked = btrim(resolution_note),
        fix_note_tidy_state = 'ORIGINAL_KEPT',
        fix_note_tidy_hash = COALESCE(fix_note_tidy_hash, encode(sha256(convert_to(btrim(resolution_note), 'UTF8')), 'hex')),
        fix_note_checked_by_user_id = NULL,
        fix_note_checked_by_name = 'System',
        fix_note_checked_at = ${now}
    WHERE repair_ticket_id = ${ticketId}::uuid
      AND fix_note_checked IS NULL
      AND btrim(COALESCE(resolution_note, '')) <> ''
  `;
}

/** The note as the API sends it: the original, the tidy beside it and the check (AC-22). */
export function fixNoteView(issue: {
  resolutionNote: string | null;
  fixNoteTidy: string | null;
  fixNoteTidyState: string;
  fixNoteChecked: string | null;
  fixNoteCheckedById: string | null;
  fixNoteCheckedByName: string | null;
  fixNoteCheckedAt: Date | null;
}) {
  return {
    original: issue.resolutionNote,
    tidy: issue.fixNoteTidy,
    tidyState: issue.fixNoteTidyState,
    checked: issue.fixNoteChecked,
    checkedBy: issue.fixNoteCheckedAt
      ? { id: issue.fixNoteCheckedById, name: issue.fixNoteCheckedByName }
      : null,
    checkedAt: issue.fixNoteCheckedAt,
  };
}
