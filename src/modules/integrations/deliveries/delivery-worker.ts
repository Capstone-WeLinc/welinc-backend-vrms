import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import type { Env } from '../../../config/env';
import { reportJobFailure } from '../../../monitoring/job-failure';
import { SettingsService } from '../../../settings/settings.service';
import {
  NOTHING_TO_SEND,
  NotificationEmailSender,
  smtpRetryable,
} from '../../notifications/email/notification-email.sender';
import {
  NO_PUSH_TO_SEND,
  PushSender,
} from '../../notifications/push/push.sender';
import { ServiceTokens } from '../service-tokens';
import { isHttpKind, KIND_ROUTES, type KindRoute } from './delivery-kinds';
import {
  DeliveryStore,
  type ClaimedDelivery,
  type SentVersion,
} from './delivery-store';
import {
  errorFromBody,
  errorFromThrown,
  nextState,
  SEND_TIMEOUT_MS,
  type SendOutcome,
} from './retry-rule';

export const DELIVERY_INTERVAL_MS = 15_000;
/** Rows of different lines are sent side by side, this many at a time. */
export const SEND_CONCURRENCY = 5;

/** Tests pass their own fetch; the app uses the global one. */
export const DELIVERY_FETCH = Symbol('DELIVERY_FETCH');

export type TickResult = { claimed: number; sent: number; failed: number };

type DeliveryStatus = 'SENT' | 'PENDING' | 'FAILED' | 'DISMISSED';

/** The person an email row is for (spec 0031 payload: `{ recipientUserId, notificationIds }`). */
function emailRecipient(row: ClaimedDelivery): string {
  const value = row.payload.recipientUserId;
  return typeof value === 'string' ? value : '';
}

function notificationIdsOf(row: ClaimedDelivery): string[] {
  const value = row.payload.notificationIds;
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === 'string')
    : [];
}

/**
 * Spec 0029 (child 0004), AC-21: every 15 s, claims due outbox rows, posts each to the suite
 * gateway with a service token, and writes the outcome by the retry rule. Payloads are sent as
 * stored; only `eventVersion` is filled in, from the ticket, at send time.
 */
@Injectable()
export class DeliveryWorker {
  private readonly logger = new Logger(DeliveryWorker.name);
  private readonly gateway: string;
  private readonly fetchFn: typeof fetch;
  private running = false;

  constructor(
    private readonly store: DeliveryStore,
    private readonly tokens: ServiceTokens,
    private readonly settings: SettingsService,
    private readonly email: NotificationEmailSender,
    private readonly push: PushSender,
    config: ConfigService<Env, true>,
    @Optional() @Inject(DELIVERY_FETCH) fetchFn?: typeof fetch,
  ) {
    this.gateway = config
      .get('SUITE_GATEWAY_INTERNAL_URL', { infer: true })
      .replace(/\/+$/, '');
    this.fetchFn = fetchFn ?? fetch;
  }

  @Interval(DELIVERY_INTERVAL_MS)
  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.tick();
    } catch (error) {
      this.logger.error(
        `Delivery worker failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      reportJobFailure('delivery-worker', error);
    } finally {
      this.running = false;
    }
  }

  /** One pass. Exposed for tests and for a manual nudge. */
  async tick(now: () => Date = () => new Date()): Promise<TickResult> {
    const claimed = await this.store.claim(now());
    const result: TickResult = { claimed: claimed.length, sent: 0, failed: 0 };
    // Spec 0031, AC-23: a person's email rows travel together as one job, so one email each
    const jobs: (() => Promise<DeliveryStatus[]>)[] = [];
    const emailRows = new Map<string, ClaimedDelivery[]>();
    for (const row of claimed) {
      if (isHttpKind(row.kind)) {
        jobs.push(async () => [await this.deliver(row, now)]);
        continue;
      }
      // Spec 0035, AC-19: a push goes out at once, on its own
      if (row.kind === 'NOTIFICATION_PUSH') {
        jobs.push(async () => [await this.deliverPush(row, now)]);
        continue;
      }
      const recipient = emailRecipient(row);
      const group = emailRows.get(recipient) ?? [];
      if (!group.length) {
        jobs.push(() => this.deliverEmail(recipient, group, now, result));
      }
      group.push(row);
      emailRows.set(recipient, group);
    }
    let next = 0;
    const lane = async () => {
      while (next < jobs.length) {
        for (const status of await jobs[next++]()) {
          if (status === 'SENT') result.sent += 1;
          if (status === 'FAILED') result.failed += 1;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(SEND_CONCURRENCY, jobs.length) }, lane),
    );
    return result;
  }

  /**
   * Spec 0031, AC-22 to AC-25: one email for every due email row of one person. Every row in it
   * ends the same way: sent, retried, failed, or dismissed when nothing is left to send.
   */
  private async deliverEmail(
    recipient: string,
    claimed: ClaimedDelivery[],
    now: () => Date,
    result: TickResult,
  ): Promise<DeliveryStatus[]> {
    const peers = await this.store.claimEmailPeers(
      recipient,
      now(),
      claimed.map((r) => r.id),
    );
    result.claimed += peers.length;
    const rows = [...claimed, ...peers];
    const ids = [...new Set(rows.flatMap(notificationIdsOf))];
    const outcome = await this.email.send(recipient, ids);
    if (outcome.kind === 'nothing') {
      await this.store.dismissClaimed(
        rows.map((r) => r.id),
        NOTHING_TO_SEND,
      );
      return rows.map(() => 'DISMISSED');
    }
    // A bundled row whose items were all read or turned off was not in this email
    const included = new Set(outcome.included);
    const leftOut = rows.filter(
      (row) => !notificationIdsOf(row).some((id) => included.has(id)),
    );
    if (leftOut.length) {
      await this.store.dismissClaimed(
        leftOut.map((r) => r.id),
        NOTHING_TO_SEND,
      );
    }
    const at = now();
    const windowHours = this.settings.get('integration.retryWindowHours');
    const statuses: DeliveryStatus[] = leftOut.map(() => 'DISMISSED');
    for (const row of rows.filter((r) => !leftOut.includes(r))) {
      const update = nextState(outcome, row, at, windowHours, smtpRetryable);
      await this.store.settle(row.id, update, at);
      statuses.push(update.status);
    }
    if (outcome.kind !== 'answer' || outcome.status >= 300) {
      this.logger.warn(
        `Notification email (${rows.length} rows) not sent: ${outcome.kind === 'answer' ? outcome.status : 'no answer'} ${outcome.error ?? ''}`,
      );
    }
    return statuses;
  }

  /**
   * Spec 0035, AC-19 and AC-22: one item's push to the person's phones. Nothing left to send
   * (read, turned off, inactive, no phone) dismisses the row; otherwise the retry rule applies.
   */
  private async deliverPush(
    row: ClaimedDelivery,
    now: () => Date,
  ): Promise<DeliveryStatus> {
    const outcome = await this.push.send(row.id, row.payload);
    if (outcome.kind === 'nothing') {
      await this.store.dismissClaimed([row.id], NO_PUSH_TO_SEND);
      return 'DISMISSED';
    }
    const at = now();
    const update = nextState(
      outcome,
      row,
      at,
      this.settings.get('integration.retryWindowHours'),
    );
    await this.store.settle(row.id, update, at);
    if (update.status !== 'SENT') {
      this.logger.warn(
        `Push ${row.id} not sent: ${update.lastStatusCode ?? 'no answer'} ${update.lastError}`,
      );
    }
    return update.status;
  }

  private async deliver(row: ClaimedDelivery, now: () => Date) {
    if (!isHttpKind(row.kind)) throw new Error(`Not an HTTP kind: ${row.kind}`);
    const route = KIND_ROUTES[row.kind];
    let payload: Record<string, unknown> = row.payload;
    let version: SentVersion | undefined;
    if (route.versionColumn && row.repairTicketId) {
      const column = route.versionColumn;
      const eventVersion =
        (await this.store.eventVersion(row.repairTicketId, column)) + 1;
      payload = { ...payload, eventVersion };
      version = { repairTicketId: row.repairTicketId, eventVersion, column };
    }
    const outcome = await this.send(route, payload);
    const at = now();
    const update = nextState(
      outcome,
      row,
      at,
      this.settings.get('integration.retryWindowHours'),
    );
    await this.store.settle(row.id, update, at, version);
    if (update.status === 'FAILED') {
      this.logger.warn(
        `Delivery ${row.id} (${row.kind}) failed: ${update.lastStatusCode ?? 'no answer'} ${update.lastError}`,
      );
    }
    return update.status;
  }

  private async send(
    route: KindRoute,
    payload: Record<string, unknown>,
  ): Promise<SendOutcome> {
    const client = this.tokens.for(route.audience, route.scope);
    let token: string;
    try {
      token = await client.token();
    } catch (error) {
      return { kind: 'no_answer', error: errorFromThrown(error) };
    }
    try {
      const response = await this.fetchFn(`${this.gateway}${route.path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      const body = await response.text().catch(() => '');
      // The other system no longer takes this token (a key change): fetch a fresh one next time
      if (response.status === 401) client.drop();
      return {
        kind: 'answer',
        status: response.status,
        error: response.ok ? null : errorFromBody(body),
      };
    } catch (error) {
      return { kind: 'no_answer', error: errorFromThrown(error) };
    }
  }
}
