// Spec 0039, AC-25: the "Things to look at" list at verify, worked out on the server so the web and
// the phone show the same pills. Computed on read from data the ticket already holds.

export type TimeFlag =
  'OVER_USUAL' | 'UNDER_USUAL' | 'TYPED_MORE' | 'TYPED_LESS' | 'NO_TIME_LOGGED';
export type IssueFlag = TimeFlag | 'STEPS_NOT_TICKED' | 'NO_FIX_NOTE';
export type TicketFlag = 'NO_AFTER_PHOTO';

export type VerifyIssueCheck = {
  issueId: string;
  /** Pills in display order: time flags, then work checks */
  flags: IssueFlag[];
  stepsTotal: number;
  stepsUnticked: number;
  /** Text of the first unticked step by position; null when all are ticked or there are none */
  firstUntickedStep: string | null;
  hasFixNote: boolean;
  /** The logged share at the last send; null before this feature or before any send */
  loggedHours: number | null;
  /** The known fix's usual time; null with no linked fix or too few past jobs */
  usualHours: number | null;
  /** What was typed at send ("typed" on screen) */
  enteredHours: number | null;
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

type Hours = number | { toString(): string } | null | undefined;

export type VerifyIssueInput = {
  id: string;
  resolutionNote: string | null;
  followedKnownFix: boolean | null;
  steps: { position: number; text: string; checkedAt: Date | null }[];
  knowledgeEntryId?: string | null;
  hoursSpent?: Hours;
  loggedHours?: Hours;
};

export type TimeRules = {
  /** Usual time per known fix id */
  usualHours: Map<string, number | null>;
  usualPercent: number;
  gapPercent: number;
};

const num = (value: Hours) => (value == null ? null : Number(value));

/**
 * Spec 0039, AC-25: what the hours say. Every flag compares the typed hours, so an issue with none
 * typed has no time flag.
 */
export function timeFlagsFor(
  hours: {
    enteredHours: number | null;
    loggedHours: number | null;
    usualHours: number | null;
  },
  rules: Pick<TimeRules, 'usualPercent' | 'gapPercent'>,
): TimeFlag[] {
  const { enteredHours: entered, loggedHours: logged } = hours;
  const usual = hours.usualHours;
  if (entered === null) return [];
  const flags: TimeFlag[] = [];
  // "More than N percent apart", compared without dividing
  const apart = (base: number, percent: number) =>
    Math.abs(entered - base) * 100 > percent * base;
  if (usual !== null && usual > 0 && apart(usual, rules.usualPercent)) {
    flags.push(entered > usual ? 'OVER_USUAL' : 'UNDER_USUAL');
  }
  if (logged === 0) flags.push('NO_TIME_LOGGED');
  else if (logged !== null && apart(logged, rules.gapPercent)) {
    flags.push(entered > logged ? 'TYPED_MORE' : 'TYPED_LESS');
  }
  return flags;
}

export function computeVerifyChecks(
  issues: VerifyIssueInput[],
  afterPhotoCount: number,
  rules: TimeRules,
): VerifyChecks {
  const checks = issues.map((issue): VerifyIssueCheck => {
    const unticked = issue.steps
      .filter((s) => s.checkedAt === null)
      .sort((a, b) => a.position - b.position);
    const hasFixNote = (issue.resolutionNote ?? '').trim().length > 0;
    const hours = {
      enteredHours: num(issue.hoursSpent),
      loggedHours: num(issue.loggedHours),
      usualHours: issue.knowledgeEntryId
        ? (rules.usualHours.get(issue.knowledgeEntryId) ?? null)
        : null,
    };
    const flags: IssueFlag[] = [
      ...timeFlagsFor(hours, rules),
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
      ...hours,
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
