import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import type { NotificationsService } from './notifications.service';
import { channelsFor } from './preferences';
import { PreferencesService } from './preferences.service';

// Spec 0031, AC-18 to AC-20 and AC-26

const on = { emailAvailable: true, settings: new FakeSettings() };

describe('channelsFor', () => {
  it('follows the defaults with no stored choice: bell on, email from Settings (AC-20)', () => {
    expect(channelsFor('ticket.assigned', undefined, true, on)).toEqual({
      inApp: true,
      email: true,
    });
    expect(channelsFor('ticket.verified', undefined, true, on)).toEqual({
      inApp: true,
      email: false,
    });
  });

  it('keeps a stored choice even when it matches the default (AC-19)', () => {
    expect(
      channelsFor('ticket.verified', { inApp: false, email: true }, true, on),
    ).toEqual({ inApp: false, email: true });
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

describe('PreferencesService', () => {
  const user = '00000000-0000-4000-8000-000000000001';

  function build(
    stored: {
      type: string;
      inApp: boolean | null;
      email: boolean | null;
    }[] = [],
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
          };
          update: Partial<{ inApp: boolean | null; email: boolean | null }>;
        }) => {
          const type = args.where.authUserId_type.type;
          const had = rows.get(type);
          const next = had
            ? { ...had, ...args.update }
            : { type, inApp: args.create.inApp, email: args.create.email };
          rows.set(type, next);
          return Promise.resolve({ inApp: next.inApp, email: next.email });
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
    const notifications = { emailAvailable: true } as NotificationsService;
    return {
      rows,
      pref,
      service: new PreferencesService(
        prisma,
        new FakeSettings(),
        notifications,
      ),
    };
  }

  it('lists all 12 types with their lock and defaults (AC-18)', async () => {
    const { service } = build();
    const view = await service.view(user);
    expect(view.emailAvailable).toBe(true);
    expect(view.types).toHaveLength(12);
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
});
