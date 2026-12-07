// Spec 0039, AC-25: the "Things to look at" list at verify, worked out on the server so the web and
// the phone show the same pills. Computed on read from data the ticket already holds.

export type IssueFlag = 'STEPS_NOT_TICKED' | 'NO_FIX_NOTE';
export type TicketFlag = 'NO_AFTER_PHOTO';

export type VerifyIssueCheck = {
  issueId: string;
  /** Pills in display order: time flags (spec 0039, once built), then work checks */
  flags: IssueFlag[];
  stepsTotal: number;
  stepsUnticked: number;
  /** Text of the first unticked step by position; null when all are ticked or there are none */
  firstUntickedStep: string | null;
  hasFixNote: boolean;
};

export type VerifyChecks = {
  /** Ticket-level pills */
  flags: TicketFlag[];
  /** Live PROOF (After) attachments */
  afterPhotoCount: number;
  /** Total pills: ticket flags plus every issue's flags */
  count: number;
  issues: VerifyIssueCheck[];
};

export type VerifyIssueInput = {
  id: string;
  resolutionNote: string | null;
  followedKnownFix: boolean | null;
  steps: { position: number; text: string; checkedAt: Date | null }[];
};

/**
 * The seam for spec 0039's time flags (Over or Under usual time, Typed more or less than logged,
 * No time logged). There is no time log yet, so none are raised; they join here, ahead of the
 * work checks.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function timeFlagsFor(_issue: VerifyIssueInput): never[] {
  return [];
}

export function computeVerifyChecks(
  issues: VerifyIssueInput[],
  afterPhotoCount: number,
): VerifyChecks {
  const checks = issues.map((issue): VerifyIssueCheck => {
    const unticked = issue.steps
      .filter((s) => s.checkedAt === null)
      .sort((a, b) => a.position - b.position);
    const hasFixNote = (issue.resolutionNote ?? '').trim().length > 0;
    const flags: IssueFlag[] = [
      ...timeFlagsFor(issue),
      ...(unticked.length > 0 ? (['STEPS_NOT_TICKED'] as const) : []),
      // Following the guide says what fixed it, so the note is optional then
      ...(hasFixNote || issue.followedKnownFix
        ? []
        : (['NO_FIX_NOTE'] as const)),
    ];
    return {
      issueId: issue.id,
      flags,
      stepsTotal: issue.steps.length,
      stepsUnticked: unticked.length,
      firstUntickedStep: unticked[0]?.text ?? null,
      hasFixNote,
    };
  });
  const flags: TicketFlag[] = afterPhotoCount === 0 ? ['NO_AFTER_PHOTO'] : [];
  return {
    flags,
    afterPhotoCount,
    count: flags.length + checks.reduce((n, c) => n + c.flags.length, 0),
    issues: checks,
  };
}
