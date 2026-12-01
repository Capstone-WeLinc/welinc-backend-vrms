import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import pg from 'pg';
import type { Env } from '../../config/env';
import { ChannelMessage, NOTIFY_CHANNEL } from './notify-channel';

// Spec 0031, Fan out: each replica holds one dedicated `pg` client (not through Prisma, whose
// pool hands connections around) that LISTENs on the channel, and hands each message to the
// streams this replica holds. On a reconnect it tells every open stream to resync, because
// messages sent while it was away are lost.

/** What a stream hears: a channel message for its person, or a resync after a reconnect. */
export type BusEvent = ChannelMessage | { k: 'resync' };

type Listener = (event: BusEvent) => void;

export const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

/** AC-11 and the API surface: at most this many open streams per person on one replica. */
export const STREAMS_PER_PERSON = 5;

@Injectable()
export class NotificationBus
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(NotificationBus.name);
  private readonly byUser = new Map<string, Set<Listener>>();
  private client: pg.Client | null = null;
  private attempt = 0;
  private stopped = false;
  private retry: NodeJS.Timeout | null = null;

  constructor(private readonly config: ConfigService<Env, true>) {}

  onApplicationBootstrap() {
    void this.connect();
  }

  async onApplicationShutdown() {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    await this.client?.end().catch(() => undefined);
  }

  /** How many streams this person has open on this replica. */
  openCount(userId: string): number {
    return this.byUser.get(userId)?.size ?? 0;
  }

  subscribe(userId: string, listener: Listener): () => void {
    const set = this.byUser.get(userId) ?? new Set<Listener>();
    set.add(listener);
    this.byUser.set(userId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.byUser.delete(userId);
    };
  }

  /** Routes one channel message to the listeners it names. Public for tests. */
  dispatch(message: ChannelMessage) {
    const send = (userId: string) =>
      this.byUser.get(userId)?.forEach((listen) => listen(message));
    switch (message.k) {
      case 'new':
        Object.keys(message.u).forEach(send);
        return;
      case 'read':
      case 'unread':
        send(message.u);
        return;
      case 'ticket':
      case 'queue':
        // Spec 0037, AC-4: ids and queue names only, so every open stream may hear them
        this.byUser.forEach((set) => set.forEach((listen) => listen(message)));
        return;
      case 'perm':
        if (message.u === '*') {
          this.byUser.forEach((set) =>
            set.forEach((listen) => listen(message)),
          );
        } else {
          message.u.forEach(send);
        }
    }
  }

  private async connect() {
    if (this.stopped) return;
    const client = new pg.Client({
      connectionString: this.config.get('DATABASE_URL', { infer: true }),
    });
    client.on('notification', (msg) => {
      if (msg.channel !== NOTIFY_CHANNEL || !msg.payload) return;
      try {
        this.dispatch(JSON.parse(msg.payload) as ChannelMessage);
      } catch (err) {
        this.logger.warn(`Bad notification payload: ${reason(err)}`);
      }
    });
    const lost = (err?: unknown) => {
      if (this.client !== client) return;
      this.client = null;
      client.removeAllListeners();
      void client.end().catch(() => undefined);
      if (err) this.logger.warn(`LISTEN connection lost: ${reason(err)}`);
      this.schedule();
    };
    client.on('error', lost);
    client.on('end', () => lost());
    try {
      await client.connect();
      await client.query(`LISTEN ${NOTIFY_CHANNEL}`);
      this.client = client;
      const reconnected = this.attempt > 0;
      this.attempt = 0;
      if (reconnected) {
        this.logger.log('LISTEN connection back; open streams resync');
        this.byUser.forEach((set) =>
          set.forEach((listen) => listen({ k: 'resync' })),
        );
      }
    } catch (err) {
      client.removeAllListeners();
      void client.end().catch(() => undefined);
      this.logger.warn(`LISTEN connect failed: ${reason(err)}`);
      this.schedule();
    }
  }

  private schedule() {
    if (this.stopped) return;
    const wait = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt += 1;
    this.retry = setTimeout(() => void this.connect(), wait);
  }
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}
