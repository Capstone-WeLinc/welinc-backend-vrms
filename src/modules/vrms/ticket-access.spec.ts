import { ForbiddenException } from '@nestjs/common';
import type { RepairTicket } from '@prisma/client';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import {
  assertTicketAction,
  assertTicketReadable,
  atGarage,
} from './ticket-access';

// covers: spec 0046, AC-3 and AC-5: the read and action checks every ticket route uses

const ME = '11111111-1111-4111-8111-111111111111';
const MARIKINA = 'aaaaaaaa-0000-4000-8000-000000000001';
const PULILAN = 'aaaaaaaa-0000-4000-8000-000000000002';

const CHIEF: PermissionKey[] = [
  'ticket.view_all',
  'ticket.edit',
  'ticket.verify',
  'ticket.files.remove_any',
];

const ticketAt = (garageId: string, assignedTo?: string) =>
  ({
    id: 't1',
    garageId,
    garage: { name: garageId === PULILAN ? 'Pulilan' : 'Marikina' },
    assignments: assignedTo ? [{ mechanic: { authUserId: assignedTo } }] : [],
  }) as unknown as RepairTicket & { garage: { name: string } };

const refusal = (run: () => void) => {
  try {
    run();
  } catch (error) {
    return error as ForbiddenException;
  }
  throw new Error('expected a refusal');
};

describe('assertTicketReadable (spec 0046, AC-5)', () => {
  it('names the garage to a limited holder of ticket.view_all', () => {
    const chief = buildAbility(ME, new Set(CHIEF), [MARIKINA]);
    const error = refusal(() =>
      assertTicketReadable(chief, ticketAt(PULILAN), 'not assigned'),
    );
    expect(error.getStatus()).toBe(403);
    expect(error.getResponse()).toMatchObject({
      code: 'OTHER_GARAGE',
      garage: 'Pulilan',
      message: 'This ticket is at Pulilan. Ask an Admin if you need it.',
    });
  });

  it('names no garage to someone without ticket.view_all', () => {
    const mechanic = buildAbility(
      ME,
      new Set<PermissionKey>(['ticket.view']),
      [],
    );
    const error = refusal(() =>
      assertTicketReadable(mechanic, ticketAt(PULILAN), 'not assigned'),
    );
    expect(error.getResponse()).not.toMatchObject({ code: 'OTHER_GARAGE' });
  });

  it('passes a ticket in the garages, and one assigned elsewhere', () => {
    const chief = buildAbility(ME, new Set(CHIEF), [MARIKINA]);
    expect(() =>
      assertTicketReadable(chief, ticketAt(MARIKINA), 'x'),
    ).not.toThrow();
    expect(() =>
      assertTicketReadable(chief, ticketAt(PULILAN, ME), 'x'),
    ).not.toThrow();
  });
});

describe('assertTicketAction (spec 0046, AC-3)', () => {
  it('refuses a borrowed Chief the wider rights on a ticket they can read', () => {
    const chief = buildAbility(ME, new Set(CHIEF), [MARIKINA]);
    const borrowed = ticketAt(PULILAN, ME);
    expect(() => assertTicketReadable(chief, borrowed, 'x')).not.toThrow();
    expect(
      refusal(() => assertTicketAction(chief, borrowed, 'edit')).getStatus(),
    ).toBe(403);
  });

  it('lets an unlimited holder act in every garage', () => {
    const admin = buildAbility(ME, new Set(CHIEF), null);
    expect(() =>
      assertTicketAction(admin, ticketAt(PULILAN), 'edit'),
    ).not.toThrow();
  });
});

describe('atGarage (spec 0046)', () => {
  it('answers a wider right per garage', () => {
    const chief = buildAbility(ME, new Set(CHIEF), [MARIKINA]);
    expect(atGarage(chief, 'removeAny', MARIKINA)).toBe(true);
    expect(atGarage(chief, 'removeAny', PULILAN)).toBe(false);
  });

  it('keeps verify a role level right in the garage, ignoring the own work rule', () => {
    const chief = buildAbility(ME, new Set(CHIEF), [MARIKINA]);
    expect(atGarage(chief, 'verify', MARIKINA)).toBe(true);
  });
});
