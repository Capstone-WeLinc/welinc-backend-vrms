import { computeVerifyChecks } from './verify-checks';

const step = (position: number, text: string, ticked: boolean) => ({
  position,
  text,
  checkedAt: ticked ? new Date() : null,
});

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
    );
    expect(r.flags).toEqual(['NO_AFTER_PHOTO']);
    expect(r.afterPhotoCount).toBe(0);
    expect(r.issues[1].flags).toEqual([]);
    expect(r.count).toBe(3);
  });
});
