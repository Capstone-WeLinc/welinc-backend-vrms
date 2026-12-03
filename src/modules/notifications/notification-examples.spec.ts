import { exampleText, NOTIFICATION_TYPES } from './notification-catalog';

// Spec 0035, AC-37

describe('exampleText', () => {
  it.each(NOTIFICATION_TYPES)('%s has a full preview', (type) => {
    const { title, message } = exampleText(type);
    for (const text of [title, message]) {
      expect(text).not.toBe('');
      // A missing sample value shows as one of these
      expect(text).not.toMatch(/undefined|null|NaN|no date|\s{2}|""|\(\)/);
      expect(text).not.toMatch(/ [.,:;]|^\s|\s$/);
    }
  });
});
