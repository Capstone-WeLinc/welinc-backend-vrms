import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  FleetUnavailableError,
  VmmsFleetClient,
  type OutsideShop,
} from './vmms-fleet.client';

// Spec 0029 (child 0002), AC-36: the outside shop picker reads VMMS's active shop list. The last
// good list is kept in memory for 24 hours and answered as stale when VMMS can't be reached.

export const SHOP_LIST_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Until VMMS serves `GET /vmms/fleet/outsourced-providers` (ask 6), a 404 answers this list, with
 * fixed ids, so the picker and the stored shop work end to end. VMMS reads only the shop's name
 * from repair events, so a stub id never reaches it. Remove once ask 6 lands.
 */
export const STUB_SHOPS: OutsideShop[] = [
  { id: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a01', name: 'Bulacan Diesel Works' },
  {
    id: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a02',
    name: 'Laguna Truck Body and Paint',
  },
  {
    id: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a03',
    name: 'Marikina Brake and Clutch Center',
  },
  {
    id: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a04',
    name: 'Valenzuela Fuel Injection Services',
  },
];

export type ShopList = { shops: OutsideShop[]; stale: boolean };

/**
 * Spec 0038 (0002 AC-16): where a list came from. A send needs `vmms`: a kept list or the stand in
 * shops would queue a repair event VMMS refuses for a shop it doesn't list.
 */
export type ShopSource = 'vmms' | 'stub' | 'kept';
export type SourcedShopList = ShopList & { source: ShopSource };

/** 0002 AC-31: the plain answer when a send can't reach VMMS's live list. */
export const VMMS_LIST_UNAVAILABLE =
  "VMMS can't be reached, so the shop list isn't available. Try again in a minute.";

@Injectable()
export class OutsideShopsService {
  private readonly logger = new Logger(OutsideShopsService.name);
  private last: { shops: OutsideShop[]; at: number } | null = null;

  constructor(private readonly fleet: VmmsFleetClient) {}

  /** The list for the picker, or 503 `VMMS_UNAVAILABLE` when VMMS is down and none is kept. */
  async list(now = Date.now()): Promise<ShopList> {
    const { shops, stale } = await this.sourced(now);
    return { shops, stale };
  }

  /** The list and where it came from (spec 0038: a send needs `vmms`). */
  async sourced(now = Date.now()): Promise<SourcedShopList> {
    try {
      const fromVmms = await this.fleet.outsideShops();
      const shops = fromVmms ?? STUB_SHOPS;
      this.last = { shops, at: now };
      return { shops, stale: false, source: fromVmms ? 'vmms' : 'stub' };
    } catch (error) {
      if (!(error instanceof FleetUnavailableError)) throw error;
      this.logger.warn(`Outside shop list: ${error.reason}`);
      if (this.last && now - this.last.at < SHOP_LIST_TTL_MS) {
        return { shops: this.last.shops, stale: true, source: 'kept' };
      }
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'VMMS_UNAVAILABLE',
        message: VMMS_LIST_UNAVAILABLE,
      });
    }
  }

  /**
   * Spec 0038 (0002 AC-16): VMMS's live list, for a send. A kept list or the stand in shops answer
   * 503, because VMMS would refuse the repair event for a shop it doesn't list.
   */
  async live(now = Date.now()): Promise<OutsideShop[]> {
    const list = await this.sourced(now);
    if (list.source !== 'vmms') {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'VMMS_UNAVAILABLE',
        message: VMMS_LIST_UNAVAILABLE,
      });
    }
    return list.shops;
  }

  /** The shop with this id in the current (or kept) list, or null. */
  async find(id: string): Promise<OutsideShop | null> {
    const { shops } = await this.list();
    return shops.find((s) => s.id === id) ?? null;
  }
}
