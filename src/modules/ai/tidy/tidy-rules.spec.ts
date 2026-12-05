import { acceptTidy, noteHash, validateTidy } from './tidy-rules';

// covers: spec 0042 AC-21 (the digits rule and the 500 limit)

describe('acceptTidy', () => {
  it('keeps a reworded note whose numbers are all in the original', () => {
    expect(
      acceptTidy(
        'replaced pad 2 front,  torque 90 nm',
        ' Replaced both front pads, torque 90 Nm. ',
      ),
    ).toBe('Replaced both front pads, torque 90 Nm.');
  });

  it('throws away a number the original never had', () => {
    expect(
      acceptTidy('topped up coolant', 'Topped up 3 mm of coolant'),
    ).toBeNull();
    expect(acceptTidy('bled brakes', 'Bled brakes, code P0420')).toBeNull();
  });

  it('throws away empty, non string and over long results', () => {
    expect(acceptTidy('x', '  ')).toBeNull();
    expect(acceptTidy('x', 5)).toBeNull();
    expect(acceptTidy('x', 'a'.repeat(501))).toBeNull();
    expect(acceptTidy('x', 'a'.repeat(500))).not.toBeNull();
  });
});

describe('validateTidy', () => {
  it('answers per note and null where the rule failed or the note is missing', () => {
    const raw = {
      notes: [
        { note: 1, text: 'Replaced the fuse.' },
        { note: 2, text: 'Changed 3 fuses.' },
      ],
    };
    expect(
      validateTidy(raw, ['replaced fuse', 'changed fuse', 'third']),
    ).toEqual(['Replaced the fuse.', null, null]);
  });

  it('refuses a reply with no list', () => {
    expect(() => validateTidy({}, ['a'])).toThrow();
  });
});

describe('noteHash', () => {
  it('ignores surrounding space only', () => {
    expect(noteHash(' fix ')).toBe(noteHash('fix'));
    expect(noteHash('fix')).not.toBe(noteHash('fix it'));
  });
});
