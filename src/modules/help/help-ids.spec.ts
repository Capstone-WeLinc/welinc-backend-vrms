import { HELP_STEP_IDS, HELP_TIP_IDS } from './help-ids';

// covers: spec 0054 API surface (the backend lists equal the web's helpContent.ts, held to this
// fixture on both sides)

const STEPS = [
  'repairs',
  'my-repairs',
  'ticket',
  'new-repair',
  'referrals',
  'reports',
  'analytics',
  'knowledge',
  'users',
];
const TIPS = [
  'dashboard',
  'repairs',
  'ticket',
  'new-repair',
  'referrals',
  'history',
  'reports',
  'knowledge',
];

describe('help ids', () => {
  it('match the step and tip tables in spec 0054', () => {
    expect([...HELP_STEP_IDS]).toEqual(STEPS);
    expect([...HELP_TIP_IDS]).toEqual(TIPS);
  });

  it('fit the varchar(30) columns', () => {
    for (const id of [...STEPS, ...TIPS])
      expect(id.length).toBeLessThanOrEqual(30);
  });
});
