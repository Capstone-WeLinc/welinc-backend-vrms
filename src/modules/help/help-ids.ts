// Spec 0054, Feature design (Steps, Tips): the only ids PATCH /vrms/help accepts. The web keeps
// the same lists in src/features/help/helpContent.ts; help-ids.spec.ts holds both to a fixture.

export const HELP_STEP_IDS = [
  'repairs',
  'my-repairs',
  'ticket',
  'new-repair',
  'referrals',
  'reports',
  'analytics',
  'knowledge',
  'users',
] as const;

export const HELP_TIP_IDS = [
  'dashboard',
  'repairs',
  'ticket',
  'new-repair',
  'referrals',
  'history',
  'reports',
  'knowledge',
] as const;

export type HelpStepId = (typeof HELP_STEP_IDS)[number];
export type HelpTipId = (typeof HELP_TIP_IDS)[number];

export function isHelpStepId(id: string): id is HelpStepId {
  return (HELP_STEP_IDS as readonly string[]).includes(id);
}

export function isHelpTipId(id: string): id is HelpTipId {
  return (HELP_TIP_IDS as readonly string[]).includes(id);
}
