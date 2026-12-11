import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../../../auth/account-check';
import { PermissionsService } from '../../../auth/permissions/permissions.service';
import { PrismaService } from '../../../shared/prisma.service';
import { auditData, personGaragesEvent } from '../audit-events';
import type { DirectoryUser } from './auth-directory.client';
import {
  permissionsMessage,
  publish,
} from '../../notifications/notify-channel';

// Suite spec 0014 (task 13a, "VRMS Users page source"): VRMS keeps every person who holds a VRMS
// role, permanent or temporary, from the directory feed it already reads, and the Users page lists
// them from here instead of welinc-auth's GET /auth/users.

export type PersonGarageItem = {
  id: string;
  name: string;
};

/** One person on the Users page. `roles` keeps the `{ role, system }` shape the page reads. */
export type TeamPerson = {
  id: string;
  name: string;
  email: string;
  picture: string | null;
  roles: { role: string; system: 'VRMS' }[];
  temporaryRoles: string[];
  isActive: boolean;
  deleted: boolean;
  limited: boolean;
  garages: PersonGarageItem[];
  /** Spec 0050, AC-27: last authenticated VRMS request (polls excluded), ISO; null if never. */
  lastActiveAt: string | null;
  /** Spec 0050, AC-27: when the account last turned active, inactive, deleted or restored, ISO. */
  statusChangedAt: string | null;
};

type Writer = Pick<Prisma.TransactionClient, 'vrmsPerson'>;
type SignalingWriter = Pick<
  Prisma.TransactionClient,
  'vrmsPerson' | '$executeRaw'
>;

function sameList(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && [...a].sort().join() === [...b].sort().join();
}

/**
 * Applies one directory snapshot inside the caller's transaction. An erased person, or one with
 * no VRMS role left, loses their row; anyone else is written as the snapshot says. Applying the
 * same snapshot again changes nothing more.
 *
 * Spec 0031, AC-16: when a person already in VRMS gets different roles, their open tabs hear a
 * `permissions` message once this commits (a rolled back change sends nothing). Someone who left
 * VRMS hears nothing: their next request answers 401 or 403 anyway.
 */
export async function applyPerson(
  tx: SignalingWriter,
  user: DirectoryUser,
): Promise<void> {
  if (user.erased || user.roles.length === 0) {
    await tx.vrmsPerson.deleteMany({ where: { authUserId: user.id } });
    return;
  }
  const before = await tx.vrmsPerson.findUnique({
    where: { authUserId: user.id },
    select: {
      roles: true,
      temporaryRoles: true,
      isActive: true,
      deleted: true,
    },
  });
  const temporary = user.temporaryRoles ?? [];
  const data = {
    name: user.name,
    email: user.email.toLowerCase(),
    picture: user.picture,
    roles: user.roles,
    temporaryRoles: user.roles.filter((role) => temporary.includes(role)),
    isActive: user.isActive,
    deleted: user.deleted,
  };
  // Spec 0050, AC-27: stamped only when the account's state changes; left null on create, and
  // lastActiveAt is never written here, so the sync can't wipe it
  const stateChanged =
    before !== null &&
    (before.isActive !== data.isActive || before.deleted !== data.deleted);
  await tx.vrmsPerson.upsert({
    where: { authUserId: user.id },
    create: { authUserId: user.id, ...data },
    update: stateChanged ? { ...data, statusChangedAt: new Date() } : data,
  });
  if (
    before &&
    (!sameList(before.roles, data.roles) ||
      !sameList(before.temporaryRoles, data.temporaryRoles))
  ) {
    await publish(tx, [permissionsMessage([user.id], true)]);
  }
}

/** After a full read: everyone the directory no longer lists has left VRMS. */
export async function sweepPeople(
  tx: Writer,
  seen: ReadonlySet<string>,
): Promise<number> {
  const { count } = await tx.vrmsPerson.deleteMany({
    where: { authUserId: { notIn: [...seen] } },
  });
  return count;
}

/** Spec 0046: holds `ticket.view_all` and not `garages.all`; false before `garages.all` syncs (AC-26). */
export function isLimitedPerson(
  roles: readonly string[],
  permissions: Pick<PermissionsService, 'hasSynced' | 'keysFor'>,
): boolean {
  if (!permissions.hasSynced('garages.all')) return false;
  const keys = permissions.keysFor(roles);
  return keys.has('ticket.view_all') && !keys.has('garages.all');
}

export function toTeamPerson(
  row: {
    authUserId: string;
    name: string;
    email: string;
    picture: string | null;
    roles: string[];
    temporaryRoles: string[];
    isActive: boolean;
    deleted: boolean;
    personGarages?: { garage: PersonGarageItem }[];
    lastActiveAt?: Date | null;
    statusChangedAt?: Date | null;
  },
  limited = false,
): TeamPerson {
  return {
    id: row.authUserId,
    name: row.name,
    email: row.email,
    picture: row.picture,
    roles: row.roles.map((role) => ({ role, system: 'VRMS' as const })),
    temporaryRoles: row.temporaryRoles,
    isActive: row.isActive,
    deleted: row.deleted,
    limited,
    garages: (row.personGarages ?? []).map((pg) => pg.garage),
    lastActiveAt: row.lastActiveAt?.toISOString() ?? null,
    statusChangedAt: row.statusChangedAt?.toISOString() ?? null,
  };
}

@Injectable()
export class PeopleCopy {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
  ) {}

  /** `GET /vrms/people`: everyone in the copy, by name then email. */
  async list(): Promise<TeamPerson[]> {
    const rows = await this.prisma.vrmsPerson.findMany({
      include: {
        personGarages: {
          select: { garage: { select: { id: true, name: true } } },
          orderBy: { garage: { name: 'asc' } },
        },
      },
      orderBy: [{ name: 'asc' }, { email: 'asc' }],
    });
    return rows.map((row) =>
      toTeamPerson(row, isLimitedPerson(row.roles, this.permissions)),
    );
  }

  /**
   * Spec 0046, AC-7 and AC-10: replace the garages a person handles, record before and after,
   * and signal their open tabs to reload `/vrms/permissions/me`.
   */
  async setGarages(
    authUserId: string,
    garageIds: readonly string[],
    user: AuthUser,
  ): Promise<{ garages: PersonGarageItem[] }> {
    if (authUserId === user.sub) {
      throw new ForbiddenException('You cannot change your own garages.');
    }
    return this.prisma.$transaction(async (tx) => {
      const person = await tx.vrmsPerson.findUnique({
        where: { authUserId },
        select: {
          authUserId: true,
          name: true,
          personGarages: {
            select: { garage: { select: { id: true, name: true } } },
            orderBy: { garage: { name: 'asc' } },
          },
        },
      });
      if (!person) throw new NotFoundException('Person not found');

      const before = person.personGarages
        .map((row) => row.garage)
        .sort((a, b) => a.name.localeCompare(b.name));
      const heldById = new Map(before.map((g) => [g.id, g]));
      const wantedIds = [...new Set(garageIds)];
      const addedIds = wantedIds.filter((id) => !heldById.has(id));

      const foundAdded =
        addedIds.length > 0
          ? await tx.garage.findMany({
              where: {
                id: { in: addedIds },
                isActive: true,
                deletedAt: null,
              },
              select: { id: true, name: true },
            })
          : [];
      if (foundAdded.length !== addedIds.length) {
        throw new BadRequestException('That garage is no longer available.');
      }

      if (addedIds.length === 0 && wantedIds.length === heldById.size) {
        return { garages: before };
      }

      const addedById = new Map(foundAdded.map((g) => [g.id, g]));
      const after = wantedIds
        .map((id) => heldById.get(id) ?? addedById.get(id)!)
        .sort((a, b) => a.name.localeCompare(b.name));

      await tx.personGarage.deleteMany({ where: { authUserId } });
      if (after.length > 0) {
        await tx.personGarage.createMany({
          data: after.map((g) => ({ authUserId, garageId: g.id })),
        });
      }
      await tx.auditLog.create({
        data: auditData(
          user,
          personGaragesEvent(person.name, before, after),
          new Date(),
        ),
      });
      await publish(tx, [permissionsMessage([authUserId])]);
      return { garages: after };
    });
  }
}
