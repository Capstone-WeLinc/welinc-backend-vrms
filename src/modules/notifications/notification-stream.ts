import type { MessageEvent } from '@nestjs/common';
import { Observable } from 'rxjs';
import { PrismaService } from '../../shared/prisma.service';
import { InboxService, toItem } from './inbox.service';
import { BusEvent, NotificationBus } from './notification-bus';

// Spec 0031, AC-11 and AC-13: one person's stream. Pings every 25 s (under the gateway's 120 s
// read timeout), and ends after a random 150 to 180 s or at token expiry, whichever is first
// (Azure Container Apps times requests out at 240 s; the random end spreads the reconnects).

export const PING_MS = 25_000;
export const END_MIN_MS = 150_000;
export const END_MAX_MS = 180_000;
/** Never end sooner than this, so a nearly expired token can't make the browser spin. */
export const END_FLOOR_MS = 5_000;

export function streamLifetime(
  expiresAtMs: number | null,
  now: number,
  random: () => number = Math.random,
): number {
  const planned =
    END_MIN_MS + Math.floor(random() * (END_MAX_MS - END_MIN_MS + 1));
  const untilExpiry = expiresAtMs === null ? planned : expiresAtMs - now;
  return Math.max(Math.min(planned, untilExpiry), END_FLOOR_MS);
}

/** The `exp` of a bearer token the guard already verified, in ms; null when unreadable. */
export function bearerExpiry(authorization: string | undefined): number | null {
  const token = authorization?.replace(/^Bearer\s+/i, '');
  const payload = token?.split('.')[1];
  if (!payload) return null;
  try {
    const exp = (
      JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        exp?: unknown;
      }
    ).exp;
    return typeof exp === 'number' ? exp * 1000 : null;
  } catch {
    return null;
  }
}

export function openStream(deps: {
  userId: string;
  lifetimeMs: number;
  bus: NotificationBus;
  inbox: InboxService;
  prisma: PrismaService;
}): Observable<MessageEvent> {
  const { userId, bus, inbox, prisma } = deps;
  return new Observable<MessageEvent>((sub) => {
    // One message at a time, so a burst arrives in order
    let chain = Promise.resolve();
    const handle = async (event: BusEvent) => {
      switch (event.k) {
        case 'new': {
          const ids = event.u[userId] ?? [];
          if (!ids.length) return;
          // Read by id, scoped to this person, before pushing (Fan out)
          const rows = await prisma.notification.findMany({
            where: { id: { in: ids }, recipientUserId: userId, inApp: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          });
          if (!rows.length) return;
          const counts = await inbox.counts(userId);
          for (const row of rows) {
            sub.next({
              type: 'notification',
              data: { item: toItem(row), counts },
            });
          }
          return;
        }
        case 'read': {
          const counts = await inbox.counts(userId);
          const which = event.all
            ? { all: true }
            : event.ticketId
              ? { ticketId: event.ticketId }
              : { ids: event.ids ?? [] };
          sub.next({ type: 'read', data: { ...which, counts } });
          return;
        }
        case 'unread':
          sub.next({
            type: 'unread',
            data: { id: event.id, counts: await inbox.counts(userId) },
          });
          return;
        case 'perm':
          // Silent: no bell item. `roles` asks the browser to refresh its token first (AC-16)
          sub.next({
            type: 'permissions',
            data: event.r ? { roles: true } : {},
          });
          return;
        case 'ticket':
          // Spec 0037, AC-4: ids only, no ticket data and no bell item
          sub.next({
            type: 'ticket',
            data: 'all' in event ? { all: true } : { ids: event.t },
          });
          return;
        case 'queue':
          sub.next({ type: 'queue', data: { q: event.q } });
          return;
        case 'resync':
          // The LISTEN connection came back: anything sent meanwhile was lost, so refetch
          sub.next({
            type: 'read',
            data: { resync: true, counts: await inbox.counts(userId) },
          });
      }
    };
    const unsubscribe = bus.subscribe(userId, (event) => {
      chain = chain.then(() => handle(event)).catch(() => undefined);
    });
    const ping = setInterval(
      () => sub.next({ type: 'ping', data: {} }),
      PING_MS,
    );
    const end = setTimeout(() => sub.complete(), deps.lifetimeMs);
    return () => {
      clearInterval(ping);
      clearTimeout(end);
      unsubscribe();
    };
  });
}
