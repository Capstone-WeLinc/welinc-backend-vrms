import type { PermissionKey } from '../../auth/permissions/catalog';
import { FakePermissions } from '../../auth/permissions/permissions.fake';
import { UserRole } from '../../auth/built-in-roles.testing';
import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import type { NotificationsService } from './notifications.service';
import { channelsFor, receivableLock } from './preferences';
import { PreferencesService } from './preferences.service';

// Spec 0031, AC-18 to AC-20 and AC-26

const on = { emailAvailable: true, settings: new FakeSettings() };

describe('channelsFor', () => {
  it('follows the defaults with no stored choice: bell on, email from Settings (AC-20)', () => {
    expect(channelsFor('ticket.assigned', undefined, true, on)).toEqual({
      inApp: true,
      email: true,
      push: false,
    });
    expect(channelsFor('ticket.verified', undefined, true, on)).toEqual({
      inApp: true,
      email: false,
      push: false,
    });
  });

  it('keeps a stored choice even when it matches the default (AC-19)', () => {
    expect(
      channelsFor('ticket.verified', { inApp: false, email: true }, true, on),
    ).toEqual({ inApp: false, email: true, push: false });
  });

  it('never lets the Bell off for your own assignments and send backs (AC-18)', () => {
    for (const type of ['ticket.assigned', 'ticket.sent_back'] as const) {
      expect(
        channelsFor(type, { inApp: false, email: null }, true, on).inApp,
      ).toBe(true);
    }
  });

  it('lets overdue leave the bell only for alerts received as a verifier (AC-18)', () => {
    const off = { inApp: false, email: null };
    expect(channelsFor('ticket.overdue', off, true, on).inApp).toBe(true);
    expect(channelsFor('ticket.overdue', off, false, on).inApp).toBe(false);
  });

  it('reads a changed Settings default for people who have not chosen (AC-20)', () => {
    const settings = new FakeSettings({
      'notifications.email.ticket_verified': true,
    });
    expect(
      channelsFor('ticket.verified', undefined, true, {
        emailAvailable: true,
        settings,
      }).email,
    ).toBe(true);
  });

  it('sends no email at all without a sender, whatever the choice (AC-26)', () => {
    expect(
      channelsFor('ticket.assigned', { inApp: null, email: true }, true, {
        emailAvailable: false,
        settings: new FakeSettings(),
      }).email,
    ).toBe(false);
  });
});

// VRMS spec 0035, AC-19, AC-20 and AC-23: the Push channel
describe('channelsFor, push', () => {
  const pushOn = { ...on, pushAvailable: true };

  it('follows the push default from Settings with no stored choice (AC-20)', () => {
    expect(channelsFor('ticket.assigned', undefined, true, pushOn).push).toBe(
      true,
    );
    expect(channelsFor('ticket.verified', undefined, true, pushOn).push).toBe(
      false,
    );
  });

  it('keeps a stored push choice and never locks it', () => {
    const off = { inApp: null, email: null, push: false };
    expect(channelsFor('ticket.assigned', off, true, pushOn)).toEqual({
      inApp: true,
      email: true,
      push: false,
    });
    expect(
      channelsFor(
        'ticket.verified',
        { inApp: null, email: null, push: true },
        true,
        pushOn,
      ).push,
    ).toBe(true);
  });

  it('sends no push without the Expo access token, whatever the choice (AC-23)', () => {
    expect(
      channelsFor(
        'ticket.assigned',
        { inApp: null, email: null, push: true },
        true,
        on,
      ).push,
    ).toBe(false);
  });

  it('reads a changed push default', () => {
    const settings = new FakeSettings({
      'notifications.push.ticket_verified': true,
    });
    expect(
      channelsFor('ticket.verified', undefined, true, {
        emailAvailable: false,
        pushAvailable: true,
        settings,
      }).push,
    ).toBe(true);
  });
});

describe('receivableLock (AC-18, amended 2026-11-28)', () => {
  const keys = (...k: PermissionKey[]) => new Set<PermissionKey>(k);

  it('lists a mechanic type only with ticket.assignable', () => {
    expect(receivableLock('ticket.verified', keys())).toBeNull();
    expect(receivableLock('ticket.verified', keys('ticket.assignable'))).toBe(
      'none',
    );
  });

  it('lists a permission type only with its key', () => {
    expect(
      receivableLock('referral.received', keys('ticket.assignable')),
    ).toBeNull();
    expect(
      receivableLock('referral.received', keys('integration.respond')),
    ).toBe('none');
  });

  it('works out the overdue lock from the keys held', () => {
    expect(receivableLock('ticket.overdue', keys('ticket.assignable'))).toBe(
      'all',
    );
    expect(receivableLock('ticket.overdue', keys('ticket.verify'))).toBe(
      'none',
    );
    expect(
      receivableLock(
        'ticket.overdue',
        keys('ticket.assignable', 'ticket.verify'),
      ),
    ).toBe('assigned');
  });

  it('keeps your own work locked', () => {
    expect(receivableLock('ticket.assigned', keys('ticket.assignable'))).toBe(
      'all',
    );
  });
});

describe('PreferencesService', () => {
  const role = (r: string) => ({ role: r, system: 'VRMS' });
  const user = {
    sub: '00000000-0000-4000-8000-000000000001',
    roles: [role(UserRole.CHIEF_MECHANIC)],
  };

  function build(
    stored: {
      type: string;
      inApp: boolean | null;
      email: boolean | null;
      push?: boolean | null;
    }[] = [],
    hasDevice = false,
  ) {
    const rows = new Map(stored.map((r) => [r.type, { ...r }]));
    const pref = {
      findMany: jest.fn(() =>
        Promise.resolve([...rows.values()].map((r) => ({ ...r }))),
      ),
      upsert: jest.fn(
        (args: {
          where: { authUserId_type: { type: string } };
          create: {
            type: string;
            inApp: boolean | null;
            email: boolean | null;
            push: boolean | null;
          };
          update: Partial<{
            inApp: boolean | null;
            email: boolean | null;
            push: boolean | null;
          }>;
        }) => {
          const type = args.where.authUserId_type.type;
          const had = rows.get(type);
          const next = had
            ? { ...had, ...args.update }
            : {
                type,
                inApp: args.create.inApp,
                email: args.create.email,
                push: args.create.push,
              };
          rows.set(type, next);
          return Promise.resolve({
            inApp: next.inApp,
            email: next.email,
            push: next.push ?? null,
          });
        },
      ),
      delete: jest.fn(
        (args: { where: { authUserId_type: { type: string } } }) => {
          rows.delete(args.where.authUserId_type.type);
          return Promise.resolve({});
        },
      ),
    };
    const prisma = {
      notificationPreference: pref,
      $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ notificationPreference: pref }),
    } as unknown as PrismaService;
    const notifications = {
      emailAvailable: true,
      pushAvailable: true,
    } as NotificationsService;
    const devices = { hasDevice: jest.fn(() => Promise.resolve(hasDevice)) };
    return {
      rows,
      pref,
      service: new PreferencesService(
        prisma,
        new FakeSettings(),
        notifications,
        new FakePermissions() as never,
        devices as never,
      ),
    };
  }

  it('lists only the types each seeded role can receive (AC-18)', async () => {
    const { service } = build();
    const count = async (r: string) =>
      (await service.view({ sub: user.sub, roles: [role(r)] })).types.length;
    // Spec 0033: the mechanics' override notice, and the verifiers' (Chief and Admin hold verify).
    // Spec 0034: a mechanic hears the answer to a transfer request; ticket.assign holders hear of one
    // Spec 0039: ticket.work holders also hear that their clock stopped itself
    // Spec 0049, AC-19: the hold answers and Parts late reach mechanics; approvers also hear of a
    // new hold
    expect(await count(UserRole.MECHANIC)).toBe(18);
    // Spec 0038: the Chief sends and closes shop jobs (approved, returned); the Admin also approves
    // (approval needed) and, as a sender, hears of an outsourced ticket's deadline (due soon)
    // Spec 0041: reports.view holders also see the two report notices
    // Spec 0046: integration.respond adds the four notices from other systems, and every
    // ticket.assign holder (and every mechanic) hears of a move to another garage and of someone deleting their account
    expect(await count(UserRole.CHIEF_MECHANIC)).toBe(31);
    // Spec 0029 (child 0005): integration.respond adds the retirement request and VMMS's decision
    expect(await count(UserRole.ADMIN)).toBe(19);
    expect(await count('C_NOTHING')).toBe(0);
    const admin = await service.view({
      sub: user.sub,
      roles: [role(UserRole.ADMIN)],
    });
    // Spec 0038, 0002 AC-21: locked for the tickets they sent to a shop, free otherwise
    expect(
      admin.types.find((t) => t.type === 'ticket.overdue')?.bellLocked,
    ).toBe('assigned');
    const mechanic = await service.view({
      sub: user.sub,
      roles: [role(UserRole.MECHANIC)],
    });
    expect(
      mechanic.types.find((t) => t.type === 'ticket.overdue'),
    ).toMatchObject({
      bell: true,
      bellLocked: 'all',
    });
  });

  it('keeps a stored choice for a type the caller no longer sees', async () => {
    // Admin only (ticket.outsource.approve), so the Chief doesn't see it
    const hidden = 'outsource.approval_needed';
    const { service, rows } = build([
      { type: hidden, inApp: false, email: null },
    ]);
    await service.update(user, [{ type: hidden, email: true }]);
    expect(rows.get(hidden)).toMatchObject({
      inApp: false,
      email: true,
    });
    const view = await service.view(user);
    expect(view.types.some((t) => t.type === hidden)).toBe(false);
  });

  it('shows the Chief every work type with the overdue verifier choice (AC-18)', async () => {
    const { service } = build();
    const view = await service.view(user);
    expect(view.emailAvailable).toBe(true);
    const assigned = view.types.find((t) => t.type === 'ticket.assigned');
    expect(assigned).toMatchObject({
      bell: true,
      bellLocked: 'all',
      email: true,
      emailDefault: true,
      customized: false,
    });
    expect(
      view.types.find((t) => t.type === 'ticket.overdue')?.bellLocked,
    ).toBe('assigned');
  });

  it('refuses Bell off for a locked type with 422 TYPE_LOCKED and writes nothing', async () => {
    const { service, pref } = build();
    await expect(
      service.update(user, [
        { type: 'ticket.verified', bell: false },
        { type: 'ticket.sent_back', bell: false },
      ]),
    ).rejects.toMatchObject({ response: { code: 'TYPE_LOCKED' } });
    expect(pref.upsert).not.toHaveBeenCalled();
  });

  it('refuses an unknown type with 422 UNKNOWN_TYPE', async () => {
    const { service } = build();
    await expect(
      service.update(user, [{ type: 'ticket.exploded', email: true }]),
    ).rejects.toMatchObject({ response: { code: 'UNKNOWN_TYPE' } });
  });

  it('stores a touched switch and leaves the other one following the default (AC-19)', async () => {
    const { service, rows } = build();
    const view = await service.update(user, [
      { type: 'ticket.verified', email: false },
    ]);
    expect(rows.get('ticket.verified')).toMatchObject({
      inApp: null,
      email: false,
    });
    expect(
      view.types.find((t) => t.type === 'ticket.verified')?.customized,
    ).toBe(true);
  });

  it('deletes the row once both choices are cleared (Reset to defaults, AC-19)', async () => {
    const { service, rows } = build([
      { type: 'ticket.verified', inApp: false, email: true },
    ]);
    await service.update(user, [
      { type: 'ticket.verified', bell: null, email: null },
    ]);
    expect(rows.has('ticket.verified')).toBe(false);
  });

  it('accepts null for a locked Bell, which only clears a choice', async () => {
    const { service } = build();
    await expect(
      service.update(user, [
        { type: 'ticket.assigned', bell: null, email: null },
      ]),
    ).resolves.toBeDefined();
  });

  // VRMS spec 0035, AC-17, AC-23 and AC-23a
  it("answers push availability, the phone flag and each type's push choice", async () => {
    const { service } = build([], true);
    const view = await service.view(user);
    expect(view).toMatchObject({ pushAvailable: true, hasPushDevice: true });
    expect(view.types.find((t) => t.type === 'ticket.assigned')?.push).toEqual({
      value: true,
      default: true,
    });
    expect(view.types.find((t) => t.type === 'ticket.verified')?.push).toEqual({
      value: false,
      default: false,
    });
  });

  it('stores a push choice, also for a locked Bell type, and counts it as customized', async () => {
    const { service, rows } = build();
    const view = await service.update(user, [
      { type: 'ticket.assigned', push: false },
    ]);
    expect(rows.get('ticket.assigned')).toMatchObject({
      inApp: null,
      email: null,
      push: false,
    });
    expect(view.types.find((t) => t.type === 'ticket.assigned')).toMatchObject({
      push: { value: false, default: true },
      customized: true,
    });
  });

  it('keeps a row whose only choice left is push', async () => {
    const { service, rows } = build([
      { type: 'ticket.verified', inApp: false, email: null, push: true },
    ]);
    await service.update(user, [{ type: 'ticket.verified', bell: null }]);
    expect(rows.has('ticket.verified')).toBe(true);
  });
});
