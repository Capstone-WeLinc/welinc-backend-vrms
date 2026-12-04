import { personActor } from './notifications.service';

const user = (...roles: string[]) => ({
  sub: 'user-1',
  email: 'someone@welinc.com',
  name: 'Some Person',
  system: 'VRMS',
  roles: roles.map((role) => ({ role, system: 'VRMS' })),
});

describe('personActor', () => {
  it.each([
    ['CHIEF_MECHANIC', 'Chief Mechanic'],
    ['ADMIN', 'Admin'],
    ['MECHANIC', 'Mechanic'],
    ['C_PARTS_CLERK', 'Parts Clerk'],
  ])('names a %s as %s, never the person', (role, words) => {
    expect(personActor(user(role))).toEqual({ userId: 'user-1', name: words });
  });

  it("reads only the caller's VRMS roles", () => {
    const actor = personActor({
      ...user('MECHANIC'),
      roles: [
        { role: 'ADMIN', system: 'BMS' },
        { role: 'MECHANIC', system: 'VRMS' },
      ],
    });

    expect(actor.name).toBe('Mechanic');
  });

  it('still names no person when the token holds no VRMS role', () => {
    expect(personActor(user()).name).toBe('A VRMS user');
  });
});
