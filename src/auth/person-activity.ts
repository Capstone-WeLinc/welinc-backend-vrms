import { Injectable, Logger, SetMetadata } from '@nestjs/common';
import { PrismaService } from '../shared/prisma.service';

// Spec 0050, AC-27: "Last active" on the Users page is the last authenticated VRMS request a
// person made (web or phone), coarse to 10 minutes. Background polls never count, so a tab left
// open does not look active.

export const BACKGROUND_POLL_KEY = 'backgroundPoll';

/** A route the web app calls on a timer: it never moves the caller's last active time. */
export const BackgroundPoll = () => SetMetadata(BACKGROUND_POLL_KEY, true);

/**
 * A client marks a timer driven request on any route with `X-VRMS-Background: 1` (lower case as
 * Express stores it). Any other value, or no header, counts as activity.
 */
export const BACKGROUND_HEADER = 'x-vrms-background';

export const ACTIVITY_WINDOW_MS = 10 * 60 * 1000;

export function isBackgroundRequest(headers: {
  [name: string]: string | string[] | undefined;
}): boolean {
  return headers[BACKGROUND_HEADER] === '1';
}

/**
 * Moves `vrms_people.last_active_at` at most once per 10 minutes per person. The conditional
 * write is the real guard across replicas; the in memory map only saves round trips in this one.
 * Never awaited by the caller and never throws: a failure is logged at debug and dropped.
 */
@Injectable()
export class PersonActivity {
  private readonly logger = new Logger(PersonActivity.name);
  /** When this replica last tried a write per person, set before the write. */
  private readonly lastTry = new Map<string, number>();
  private lastSweep = 0;

  constructor(private readonly prisma: PrismaService) {}

  touch(authUserId: string, now = Date.now()): void {
    try {
      const last = this.lastTry.get(authUserId);
      if (last !== undefined && now - last < ACTIVITY_WINDOW_MS) return;
      this.lastTry.set(authUserId, now);
      this.sweep(now);
      const cutoff = new Date(now - ACTIVITY_WINDOW_MS);
      // A person with no vrms_people row updates 0 rows
      this.prisma.vrmsPerson
        .updateMany({
          where: {
            authUserId,
            OR: [{ lastActiveAt: null }, { lastActiveAt: { lt: cutoff } }],
          },
          data: { lastActiveAt: new Date(now) },
        })
        .catch((error: unknown) => this.failed(error));
    } catch (error) {
      this.failed(error);
    }
  }

  /** Entries older than the window can't skip anything, so they go; keeps the map small. */
  private sweep(now: number) {
    if (now - this.lastSweep < ACTIVITY_WINDOW_MS) return;
    this.lastSweep = now;
    for (const [id, at] of this.lastTry) {
      if (now - at >= ACTIVITY_WINDOW_MS) this.lastTry.delete(id);
    }
  }

  private failed(error: unknown) {
    this.logger.debug(
      `Last active write skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  /** For tests: how many people this replica remembers. */
  get remembered(): number {
    return this.lastTry.size;
  }
}
