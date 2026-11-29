import { isDevAddress, mailRecipient, seedMailRecipient } from './seed-mail';

// covers: spec 0031 AC-24a (the staging seed mail redirect)

const TEMPLATE = 'welinc.demo+{tag}@gmail.com';

describe('mailRecipient (AC-24a)', () => {
  it('sends a seed address to the team inbox, tagged like its sign in codes', () => {
    expect(mailRecipient('mech.juan@welinc.com', TEMPLATE)).toEqual({
      to: 'welinc.demo+mech.juan@gmail.com',
      redirected: true,
    });
  });

  it('lowercases the tag and turns other characters into a dash', () => {
    expect(mailRecipient('Mech.Juan+X@WELINC.com', TEMPLATE).to).toBe(
      'welinc.demo+mech.juan-x@gmail.com',
    );
  });

  it('sends a real address as is', () => {
    expect(mailRecipient('ana.reyes@gmail.com', TEMPLATE)).toEqual({
      to: 'ana.reyes@gmail.com',
      redirected: false,
    });
  });

  it('leaves a subdomain of a seed domain alone', () => {
    expect(isDevAddress('a@sub.welinc.com')).toBe(false);
    expect(mailRecipient('a@sub.welinc.com', TEMPLATE).redirected).toBe(false);
  });

  it('handles an empty and a 60 character local part', () => {
    expect(seedMailRecipient('@welinc.com', TEMPLATE)).toBe(
      'welinc.demo+@gmail.com',
    );
    const long = 'a'.repeat(60);
    expect(seedMailRecipient(`${long}@welinc.com`, TEMPLATE)).toBe(
      `welinc.demo+${'a'.repeat(40)}@gmail.com`,
    );
  });

  it('leaves every address as is with no template', () => {
    for (const template of [undefined, '']) {
      expect(mailRecipient('mech.juan@welinc.com', template)).toEqual({
        to: 'mech.juan@welinc.com',
        redirected: false,
      });
    }
  });
});
