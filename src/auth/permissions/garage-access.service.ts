import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma.service';
import type { PermissionKey } from './catalog';
import { PermissionsService } from './permissions.service';

export type GarageChoice = {
  id: string;
  name: string;
};

@Injectable()
export class GarageAccess {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
  ) {}

  /**
   * Spec 0046: `null` means every garage; a list limits the caller to those garage ids.
   * Before `garages.all` has synced from welinc-auth, nobody is limited (AC-26).
   */
  async forPerson(
    sub: string,
    keys: ReadonlySet<PermissionKey>,
  ): Promise<string[] | null> {
    if (keys.has('garages.all') || !this.permissions.hasSynced('garages.all')) {
      return null;
    }
    if (!keys.has('ticket.view_all')) {
      return [];
    }
    const rows = await this.prisma.personGarage.findMany({
      where: { authUserId: sub },
      select: { garageId: true },
    });
    return rows.map((row) => row.garageId);
  }

  /** `garages` on `GET /vrms/permissions/me`: active garages sorted by name. */
  async meGarages(
    sub: string,
    keys: ReadonlySet<PermissionKey>,
  ): Promise<{ all: boolean; items: GarageChoice[] }> {
    const ids = await this.forPerson(sub, keys);
    const all = ids === null;
    if (!all && ids.length === 0) {
      return { all: false, items: [] };
    }
    const items = await this.prisma.garage.findMany({
      where: {
        ...(all ? {} : { id: { in: ids } }),
        isActive: true,
        deletedAt: null,
      },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return { all, items };
  }
}
