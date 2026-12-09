import type { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import type { PermissionsService } from '../../auth/permissions/permissions.service';
import type { Env } from '../../config/env';
import type { SettingsService } from '../../settings/settings.service';
import { NotificationsService } from './notifications.service';

// covers: spec 0046, AC-20 and AC-26, and the holderCount row of its Coverage table: who hears of
// an event in a garage. The permission rule and holderCount share one filter.

const PULILAN = 'aaaaaaaa-0000-4000-8000-000000000002';

const HOLDING: Record<string, string[]> = {
  'ticket.outsource.approve': ['ADMIN', 'CHIEF_MECHANIC'],
  'garages.all': ['ADMIN'],
  'ticket.view_all': ['ADMIN', 'CHIEF_MECHANIC'],
};

function setup(synced: boolean) {
  const permissions = {
    rolesHolding: (key: string) => HOLDING[key] ?? [],
    hasSynced: () => synced,
  } as unknown as PermissionsService;
  const service = new NotificationsService(
    permissions,
    {} as SettingsService,
    {} as ConfigService<Env, true>,
  );
  let where: Prisma.VrmsPersonWhereInput | undefined;
  const db = {
    vrmsPerson: {
      count: (args: { where: Prisma.VrmsPersonWhereInput }) => {
        where = args.where;
        return Promise.resolve(0);
      },
    },
  } as unknown as Prisma.TransactionClient;
  return { service, db, where: () => where };
}

describe('notices by garage (spec 0046, AC-20)', () => {
  it('keeps unlimited holders and the holders given the ticket garage', async () => {
    const { service, db, where } = setup(true);
    await service.holderCount(db, 'ticket.outsource.approve', null, PULILAN);
    expect(where()).toMatchObject({
      roles: { hasSome: ['ADMIN', 'CHIEF_MECHANIC'] },
      OR: [
        { roles: { hasSome: ['ADMIN'] } },
        { NOT: { roles: { hasSome: ['ADMIN', 'CHIEF_MECHANIC'] } } },
        { personGarages: { some: { garageId: PULILAN } } },
      ],
    });
  });

  it('limits nobody before garages.all has synced (AC-26)', async () => {
    const { service, db, where } = setup(false);
    await service.holderCount(db, 'ticket.outsource.approve', null, PULILAN);
    expect(where()).not.toHaveProperty('OR');
  });

  it('counts every holder when no garage is given, as before', async () => {
    const { service, db, where } = setup(true);
    await service.holderCount(db, 'ticket.outsource.approve', 'closer');
    expect(where()).not.toHaveProperty('OR');
    expect(where()).toMatchObject({ authUserId: { not: 'closer' } });
  });
});
