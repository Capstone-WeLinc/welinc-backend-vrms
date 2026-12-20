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

export type ShopList = { shops: OutsideShop[]; stale: boolean };

/**
 * Spec 0038 (0002 AC-16): where a list came from. A send needs `vmms`: a kept list could name a
 * shop VMMS no longer lists, and VMMS would refuse the repair event for it.
 */
export type ShopSource = 'vmms' | 'kept';
export type SourcedShopList = ShopList & { source: ShopSource };

/** 0002 AC-31: the plain answer when a send can't reach VMMS's live list. */
export const VMMS_LIST_UNAVAILABLE =
  "VMMMS can't be reached, so the shop list isn't available. Try again in a minute.";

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
      const shops = await this.fleet.outsideShops();
      // Spec 0038 (0001): route 8 is live, so a 404 is VMMS failing like any other outage
      if (!shops)
        throw new FleetUnavailableError('outside shop route answered 404');
      this.last = { shops, at: now };
      return { shops, stale: false, source: 'vmms' };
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
   * Spec 0038 (0002 AC-16): VMMS's live list, for a send. A kept list answers 503, because VMMS
   * would refuse the repair event for a shop it no longer lists.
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
