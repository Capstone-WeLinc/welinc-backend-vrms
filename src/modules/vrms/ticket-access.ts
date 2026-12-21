import { subject } from '@casl/ability';
import { accessibleBy } from '@casl/prisma';
import { ForbiddenException } from '@nestjs/common';
import type { Prisma, PrismaClient, RepairTicket } from '@prisma/client';
import {
  garagesOf,
  type AppAbility,
  type AppAction,
} from '../../auth/permissions/ability.factory';
import { DENIED } from '../../auth/permissions/permissions.guard';

/** The tickets the caller may read, as a where; null when they may read none (spec 0011, AC-10). */
export function readableTickets(
  ability: AppAbility,
): Prisma.RepairTicketWhereInput | null {
  // accessibleBy's no access marker fails a query, so answer empty before reaching Prisma
  if (!ability.can('read', 'RepairTicket')) return null;
  return accessibleBy(ability, 'read').ofType('RepairTicket');
}

/**
 * The read check for a ticket route (spec 0046, AC-5). A caller with ticket.view_all who is
 * limited to their garages gets 403 OTHER_GARAGE with the ticket's garage name. Everyone else
 * keeps the existing "not assigned" 403, so nothing outside their garages is named to them.
 */
export function assertTicketReadable(
  ability: AppAbility,
  ticket: RepairTicket & { garage: { name: string } },
  notAssigned: string,
): void {
  if (ability.can('read', subject('RepairTicket', ticket))) return;
  if (
    garagesOf(ability) !== null &&
    ability.can('ticket.view_all', 'Permission')
  ) {
    throw new ForbiddenException({
      statusCode: 403,
      code: 'OTHER_GARAGE',
      garage: ticket.garage.name,
      message: `This ticket is at ${ticket.garage.name}. Ask an Admin if you need it.`,
    });
  }
  throw new ForbiddenException(notAssigned);
}

/**
 * Spec 0046, AC-3: a route's own action on the loaded ticket, after the read check. Reading a
 * ticket (say, one the caller is borrowed for) never grants the wider rights on it.
 */
export function assertTicketAction(
  ability: AppAbility,
  ticket: RepairTicket,
  action: AppAction,
): void {
  if (!ability.can(action, subject('RepairTicket', ticket))) {
    throw new ForbiddenException(DENIED);
  }
}

/**
 * Spec 0046, Coverage: a where on the garage column of a row that belongs to a garage rather
 * than a ticket (a truck, a register request). Undefined means every garage. For a limited
 * caller a row with no garage never matches, so it needs `garages.all`.
 */
export function garageFilter(
  ability: AppAbility,
): { in: string[] } | undefined {
  const garages = garagesOf(ability);
  return garages === null ? undefined : { in: [...garages] };
}

/**
 * Spec 0046: a where that keeps a limited caller's ticket rows to the ones they may read, for
 * company wide pages that list tickets (the knowledge base, AC-24). `{}` for everyone else, so
 * nothing changes for them; null when a limited caller reads none.
 */
export function limitedTicketRows(
  ability: AppAbility,
): Prisma.RepairTicketWhereInput | null {
  if (garagesOf(ability) === null) return {};
  return readableTickets(ability);
}

/**
 * Spec 0046, AC-24: which of these tickets the caller may read. All of them for a caller who is
 * not limited, so nothing changes for them and no query is made.
 */
export async function readableTicketIds(
  db: Pick<PrismaClient, 'repairTicket'>,
  ability: AppAbility,
  ids: string[],
): Promise<Set<string>> {
  const readable = limitedTicketRows(ability);
  if (!readable) return new Set();
  if (Object.keys(readable).length === 0) return new Set(ids);
  const rows = await db.repairTicket.findMany({
    where: { AND: [readable, { id: { in: ids } }] },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

/**
 * Spec 0046, Coverage: routes that touch every garage (deliveries, releasing all of a person's
 * tickets, the old analytics) refuse a limited caller. Checked through the ability rather than
 * the `garages.all` key, so nothing is refused before that key has synced (AC-26).
 */
export function assertEveryGarage(ability: AppAbility): void {
  if (garagesOf(ability) !== null) throw new ForbiddenException(DENIED);
}

/** Spec 0046: whether a garage scoped row is the caller's (see `garageFilter`). */
export function inCallerGarages(
  ability: AppAbility,
  garageId: string | null,
): boolean {
  const garages = garagesOf(ability);
  if (garages === null) return true;
  return garageId !== null && garages.includes(garageId);
}

/**
 * Spec 0046, AC-12: the garages a list shows once the top bar's picker is applied. No pick
 * keeps the caller's own scope (null = every garage). A pick narrows it to that one garage, and a
 * garage the caller doesn't have gives none, so a filter never widens what they may read.
 */
export function pickedGarages(
  ability: AppAbility,
  picked: string | undefined,
): readonly string[] | null {
  if (!picked) return garagesOf(ability);
  return inCallerGarages(ability, picked) ? [picked] : [];
}

/**
 * Spec 0046, AC-12: `garageFilter` with the picker applied, for rows that belong to a garage
 * (a truck's referral, a ticket's expedite). Undefined means every garage.
 */
export function pickedGarageFilter(
  ability: AppAbility,
  picked: string | undefined,
): { in: string[] } | undefined {
  const garages = pickedGarages(ability, picked);
  return garages === null ? undefined : { in: [...garages] };
}

/**
 * Spec 0046, AC-12: the picker as a where on a ticket's garage, to sit beside `readableTickets`.
 * `{}` when nothing is picked (the read scope already limits the caller).
 */
export function pickedTicketWhere(
  ability: AppAbility,
  picked: string | undefined,
): Prisma.RepairTicketWhereInput {
  if (!picked) return {};
  return { garageId: { in: [...(pickedGarages(ability, picked) ?? [])] } };
}

/**
 * Spec 0046: a wider right on any ticket of `garageId`, for checks that need no ticket instance
 * (a page's flags, a role level right). It leaves out the ticket's assignments, so the rules that
 * look at them (`mine`, "nobody verifies their own work") don't apply here.
 */
export function atGarage(
  ability: AppAbility,
  action: AppAction,
  garageId: string,
): boolean {
  return ability.can(
    action,
    subject('RepairTicket', { garageId } as RepairTicket),
  );
}
