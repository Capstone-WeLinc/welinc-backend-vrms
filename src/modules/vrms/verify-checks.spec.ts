import { computeVerifyChecks } from './verify-checks';

const step = (position: number, text: string, ticked: boolean) => ({
  position,
  text,
  checkedAt: ticked ? new Date() : null,
});

const rules = {
  usualHours: new Map<string, number | null>([['fix', 1.5]]),
  usualPercent: 50,
  gapPercent: 25,
};

describe('computeVerifyChecks (spec 0039, AC-25)', () => {
  it('flags unticked steps with the first one by position', () => {
    const r = computeVerifyChecks(
      [
        {
          id: 'a',
          resolutionNote: 'Replaced pads',
          followedKnownFix: false,
          steps: [
            step(3, 'Test drive', false),
            step(1, 'Jack up', true),
            step(2, 'Swap pads', false),
          ],
        },
      ],
      1,
      rules,
    );
    expect(r.issues[0]).toMatchObject({
      flags: ['STEPS_NOT_TICKED'],
      stepsTotal: 3,
      stepsUnticked: 2,
      firstUntickedStep: 'Swap pads',
      hasFixNote: true,
    });
    expect(r.count).toBe(1);
  });

  it('flags a blank fix note and an issue with no steps raises no step flag', () => {
    const r = computeVerifyChecks(
      [{ id: 'a', resolutionNote: '   ', followedKnownFix: false, steps: [] }],
      2,
      rules,
    );
    expect(r.issues[0]).toMatchObject({
      flags: ['NO_FIX_NOTE'],
      stepsTotal: 0,
      firstUntickedStep: null,
      hasFixNote: false,
    });
  });

  it('raises no fix note flag when the mechanic followed the guide', () => {
    const r = computeVerifyChecks(
      [{ id: 'a', resolutionNote: null, followedKnownFix: true, steps: [] }],
      1,
      rules,
    );
    expect(r.issues[0]).toMatchObject({ flags: [], hasFixNote: false });
    expect(r.count).toBe(0);
  });

  it('raises NO_AFTER_PHOTO on the ticket and counts every pill', () => {
    const r = computeVerifyChecks(
      [
        {
          id: 'a',
          resolutionNote: null,
          followedKnownFix: false,
          steps: [step(1, 'x', false)],
        },
        {
          id: 'b',
          resolutionNote: 'ok',
          followedKnownFix: false,
          steps: [step(1, 'y', true)],
        },
      ],
      0,
      rules,
    );
    expect(r.flags).toEqual(['NO_AFTER_PHOTO']);
    expect(r.afterPhotoCount).toBe(0);
    expect(r.issues[1].flags).toEqual([]);
    expect(r.count).toBe(3);
  });
});

describe('time flags (spec 0039, AC-25)', () => {
  const flags = (
    hoursSpent: number | null,
    loggedHours: number | null,
    knowledgeEntryId: string | null = 'fix',
  ) =>
    computeVerifyChecks(
      [
        {
          id: 'a',
          resolutionNote: 'ok',
          followedKnownFix: false,
          steps: [],
          knowledgeEntryId,
          hoursSpent,
          loggedHours,
        },
      ],
      1,
      rules,
    ).issues[0].flags;

  it.each([
    [
      'typed less than logged and over usual',
      2.5,
      3.5,
      ['OVER_USUAL', 'TYPED_LESS'],
    ],
    ['typed more than logged', 2, 1, ['TYPED_MORE']],
    ['under usual', 0.5, 0.5, ['UNDER_USUAL']],
    ['typed with nothing logged', 1.5, 0, ['NO_TIME_LOGGED']],
    ['exactly at both limits', 2.25, 1.8, []],
    ['sent before the time log', 1.5, null, []],
    ['no hours typed', null, 0, []],
  ])('%s', (_name, typed, logged, expected) => {
    expect(flags(typed, logged)).toEqual(expected);
  });

  it('has no usual time flag without a linked fix', () => {
    expect(flags(9, 9, null)).toEqual([]);
  });

  it('counts time pills and sends the three figures', () => {
    const r = computeVerifyChecks(
      [
        {
          id: 'a',
          resolutionNote: 'ok',
          followedKnownFix: false,
          steps: [],
          knowledgeEntryId: 'fix',
          hoursSpent: 4,
          loggedHours: 1,
        },
      ],
      1,
      rules,
    );
    expect(r.count).toBe(2);
    expect(r.issues[0]).toMatchObject({
      enteredHours: 4,
      loggedHours: 1,
      usualHours: 1.5,
    });
  });
});
