import type { ConfigService } from '@nestjs/config';
import { HttpException } from '@nestjs/common';
import type { Env } from '../../../config/env';
import { FakeSettings } from '../../../settings/settings.fake';
import type {
  EmailOutcome,
  NotificationEmailSender,
} from '../../notifications/email/notification-email.sender';
import type {
  PushOutcome,
  PushSender,
} from '../../notifications/push/push.sender';
import type { ServiceTokens } from '../service-tokens';
import type { ClaimedDelivery, DeliveryStore } from './delivery-store';
import { DeliveryWorker } from './delivery-worker';
import type { RowUpdate } from './retry-rule';

// covers: spec 0029 AC-21 (the worker of child 0004: sends, versions, outcomes)

const now = new Date('2026-11-27T01:00:00Z');

function claimed(over: Partial<ClaimedDelivery> = {}): ClaimedDelivery {
  return {
    id: 'd1',
    kind: 'REPAIR_EVENT',
    payload: { eventId: 'd1', eventType: 'OPENED' },
    attempts: 1,
    firstAttemptAt: now,
    repairTicketId: 't1',
    ...over,
  };
}

function setup(
  rows: ClaimedDelivery[],
  answer: () => Promise<Response>,
  emailAnswer: () => Promise<EmailOutcome> = () =>
    Promise.resolve({
      kind: 'answer',
      status: 250,
      error: null,
      included: ['n1', 'n2', 'n3', 'n4'],
    }),
  peers: ClaimedDelivery[] = [],
  pushAnswer: () => Promise<PushOutcome> = () =>
    Promise.resolve({ kind: 'answer', status: 200, error: null }),
) {
  const settled: { id: string; update: RowUpdate; version?: unknown }[] = [];
  const store = {
    claim: jest.fn(() => Promise.resolve(rows)),
    claimEmailPeers: jest.fn((user: string) =>
      Promise.resolve(peers.filter((p) => p.payload.recipientUserId === user)),
    ),
    dismissClaimed: jest.fn(() => Promise.resolve()),
    eventVersion: jest.fn(() => Promise.resolve(4)),
    settle: jest.fn(
      (id: string, update: RowUpdate, _at: Date, version?: unknown) => {
        settled.push({ id, update, version });
        return Promise.resolve();
      },
    ),
  };
  const client = {
    token: jest.fn(() => Promise.resolve('svc-token')),
    drop: jest.fn(),
  };
  const tokens = { for: jest.fn(() => client) };
  const email = { send: jest.fn(emailAnswer) };
  const push = { send: jest.fn(pushAnswer) };
  const fetchFn = jest.fn(answer);
  const config = {
    get: () => 'http://api-gateway:3000/',
  } as unknown as ConfigService<Env, true>;
  const worker = new DeliveryWorker(
    store as unknown as DeliveryStore,
    tokens as unknown as ServiceTokens,
    new FakeSettings(),
    email as unknown as NotificationEmailSender,
    push as unknown as PushSender,
    config,
    fetchFn,
  );
  return { worker, store, client, tokens, fetchFn, settled, email, push };
}

const reply =
  (status: number, body = '') =>
  () =>
    Promise.resolve(new Response(body, { status }));

describe('DeliveryWorker.tick', () => {
  it('posts a repair event to VMMS through the gateway with a service token and the next version', async () => {
    const { worker, tokens, fetchFn, settled } = setup([claimed()], reply(202));
    await expect(worker.tick(() => now)).resolves.toEqual({
      claimed: 1,
      sent: 1,
      failed: 0,
    });
    expect(tokens.for).toHaveBeenCalledWith(
      'VMMS',
      'fleet.repair-status.write',
    );
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      'http://api-gateway:3000/vmms/integrations/vrms/repair-events',
    );
    expect(init.headers).toMatchObject({ authorization: 'Bearer svc-token' });
    // Sent as stored, with eventVersion filled in at send time: one above VMMS's last
    expect(JSON.parse(init.body as string)).toEqual({
      eventId: 'd1',
      eventType: 'OPENED',
      eventVersion: 5,
    });
    expect(settled).toEqual([
      {
        id: 'd1',
        update: { status: 'SENT', lastStatusCode: 202 },
        version: {
          repairTicketId: 't1',
          eventVersion: 5,
          column: 'vmmsEventVersion',
        },
      },
    ]);
  });

  it('numbers a BMS repair update from BMS’s own counter, apart from VMMS’s', async () => {
    const row = claimed({
      kind: 'REPAIR_UPDATE',
      payload: { eventId: 'd1', repairStatus: 'OPEN' },
    });
    const { worker, store, tokens, fetchFn, settled } = setup(
      [row],
      reply(200),
    );
    await worker.tick(() => now);
    expect(store.eventVersion).toHaveBeenCalledWith('t1', 'bmsEventVersion');
    expect(tokens.for).toHaveBeenCalledWith('BMS', 'repair.update.write');
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      'http://api-gateway:3000/bms/integrations/vrms/repair-updates',
    );
    expect(JSON.parse(init.body as string)).toMatchObject({ eventVersion: 5 });
    expect(settled[0].version).toEqual({
      repairTicketId: 't1',
      eventVersion: 5,
      column: 'bmsEventVersion',
    });
  });

  it('sends an unversioned kind as stored, with its own scope', async () => {
    const row = claimed({
      kind: 'REFERRAL_REJECTED',
      repairTicketId: null,
      payload: { eventId: 'd1' },
    });
    const { worker, store, tokens, fetchFn, settled } = setup(
      [row],
      reply(202),
    );
    await worker.tick(() => now);
    expect(store.eventVersion).not.toHaveBeenCalled();
    expect(tokens.for).toHaveBeenCalledWith(
      'VMMS',
      'repair.referral-status.write',
    );
    expect(
      JSON.parse(
        (fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1]
          .body as string,
      ),
    ).toEqual({
      eventId: 'd1',
    });
    expect(settled[0].version).toBeUndefined();
  });

  it('schedules a retry on 503 and keeps the other system’s code', async () => {
    const { worker, settled } = setup(
      [claimed()],
      reply(503, '{"code":"SERVICE_UNAVAILABLE"}'),
    );
    await worker.tick(() => now);
    expect(settled[0].update).toEqual({
      status: 'PENDING',
      nextAttemptAt: new Date(now.getTime() + 30_000),
      lastStatusCode: 503,
      lastError: 'SERVICE_UNAVAILABLE',
    });
  });

  it('fails a 409 at once and reports it as failed', async () => {
    const { worker, settled } = setup(
      [claimed()],
      reply(409, '{"code":"EVENT_VERSION_CONFLICT"}'),
    );
    await expect(worker.tick(() => now)).resolves.toMatchObject({ failed: 1 });
    expect(settled[0].update).toMatchObject({
      status: 'FAILED',
      lastStatusCode: 409,
    });
  });

  it('drops the kept token on a 401, so the retry fetches a fresh one', async () => {
    const { worker, client, settled } = setup([claimed()], reply(401));
    await worker.tick(() => now);
    expect(client.drop).toHaveBeenCalled();
    expect(settled[0].update.status).toBe('PENDING');
  });

  it('counts a token failure and a network error as retryable, never sending without a token', async () => {
    const down = setup([claimed()], reply(202));
    down.client.token.mockRejectedValueOnce(
      new HttpException({ code: 'AUTH_UNAVAILABLE' }, 503),
    );
    await down.worker.tick(() => now);
    expect(down.fetchFn).not.toHaveBeenCalled();
    expect(down.settled[0].update).toMatchObject({
      status: 'PENDING',
      lastStatusCode: null,
      lastError: 'AUTH_UNAVAILABLE',
    });

    const refused = setup([claimed()], () =>
      Promise.reject(
        new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }),
      ),
    );
    await refused.worker.tick(() => now);
    expect(refused.settled[0].update).toMatchObject({
      status: 'PENDING',
      lastError: 'ECONNREFUSED',
    });
  });

  it('sends every claimed row, at most five at a time', async () => {
    let open = 0;
    let most = 0;
    const rows = Array.from({ length: 12 }, (_, i) =>
      claimed({ id: `d${i}`, repairTicketId: `t${i}` }),
    );
    const { worker, settled } = setup(rows, async () => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 5));
      open -= 1;
      return new Response('', { status: 202 });
    });
    await expect(worker.tick(() => now)).resolves.toEqual({
      claimed: 12,
      sent: 12,
      failed: 0,
    });
    expect(most).toBe(5);
    expect(settled.map((s) => s.id).sort()).toEqual(
      rows.map((r) => r.id).sort(),
    );
  });

  it('does nothing when no row is due', async () => {
    const { worker, fetchFn, store } = setup([], reply(202));
    await expect(worker.tick(() => now)).resolves.toEqual({
      claimed: 0,
      sent: 0,
      failed: 0,
    });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(store.settle).not.toHaveBeenCalled();
  });
});

describe('DeliveryWorker.run', () => {
  it('never rethrows a failed pass', async () => {
    const { worker, store } = setup([], reply(202));
    store.claim.mockRejectedValueOnce(new Error('database down'));
    await expect(worker.run()).resolves.toBeUndefined();
  });
});

// covers: spec 0031 AC-22, AC-23 and AC-25 (the worker's email branch)
describe('DeliveryWorker.tick, notification email', () => {
  const mail = (id: string, user: string, ids: string[]) =>
    claimed({
      id,
      kind: 'NOTIFICATION_EMAIL',
      payload: { recipientUserId: user, notificationIds: ids },
      repairTicketId: null,
    });

  it("sends one email per person, with every due row of theirs, the batch's and the peers' (AC-23)", async () => {
    const { worker, email, store, settled, fetchFn } = setup(
      [
        mail('e1', 'ana', ['n1']),
        mail('e2', 'ben', ['n2']),
        mail('e3', 'ana', ['n3']),
      ],
      reply(202),
      undefined,
      [mail('e4', 'ana', ['n4'])],
    );
    const result = await worker.tick(() => now);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(email.send).toHaveBeenCalledWith('ana', ['n1', 'n3', 'n4']);
    expect(email.send).toHaveBeenCalledWith('ben', ['n2']);
    expect(store.claimEmailPeers).toHaveBeenCalledWith('ana', now, [
      'e1',
      'e3',
    ]);
    expect(settled.map((s) => s.update.status)).toEqual(
      expect.arrayContaining(['SENT', 'SENT', 'SENT']),
    );
    expect(result.sent).toBeGreaterThanOrEqual(3);
  });

  it('dismisses the rows with the reason when nothing is left to send (AC-22)', async () => {
    const { worker, store, settled } = setup(
      [mail('e1', 'ana', ['n1'])],
      reply(202),
      () => Promise.resolve({ kind: 'nothing' }),
    );
    await worker.tick(() => now);
    expect(store.dismissClaimed).toHaveBeenCalledWith(
      ['e1'],
      'Read in VRMS or turned off',
    );
    expect(settled).toEqual([]);
  });

  it('dismisses a bundled row whose items were all left out, and sends the rest (AC-22)', async () => {
    const { worker, store, settled } = setup(
      [mail('e1', 'ana', ['n1'])],
      reply(202),
      () =>
        Promise.resolve({
          kind: 'answer',
          status: 250,
          error: null,
          included: ['n1'],
        }),
      [mail('e2', 'ana', ['n2'])],
    );
    await worker.tick(() => now);
    expect(store.dismissClaimed).toHaveBeenCalledWith(
      ['e2'],
      'Read in VRMS or turned off',
    );
    expect(settled.map((s) => [s.id, s.update.status])).toEqual([
      ['e1', 'SENT'],
    ]);
  });

  it('sends a bundled row when at least one of its items is in the email (AC-22, AC-23)', async () => {
    const { worker, store, settled } = setup(
      [mail('e1', 'ana', ['n1', 'n2'])],
      reply(202),
      () =>
        Promise.resolve({
          kind: 'answer',
          status: 250,
          error: null,
          included: ['n2'],
        }),
    );
    await worker.tick(() => now);
    expect(store.dismissClaimed).not.toHaveBeenCalled();
    expect(settled.map((s) => [s.id, s.update.status])).toEqual([
      ['e1', 'SENT'],
    ]);
  });

  it('counts a left out row as dismissed, not sent (AC-22)', async () => {
    const { worker } = setup(
      [mail('e1', 'ana', ['n1'])],
      reply(202),
      () =>
        Promise.resolve({
          kind: 'answer',
          status: 250,
          error: null,
          included: ['n1'],
        }),
      [mail('e2', 'ana', ['n2']), mail('e3', 'ana', ['n3'])],
    );
    const result = await worker.tick(() => now);
    expect(result.sent).toBe(1);
  });

  it('dismisses a left out row on a timeout too, and retries only the rows in the email (AC-22, AC-25)', async () => {
    const { worker, store, settled } = setup(
      [mail('e1', 'ana', ['n1'])],
      reply(202),
      () =>
        Promise.resolve({
          kind: 'no_answer',
          error: 'ETIMEDOUT',
          included: ['n1'],
        }),
      [mail('e2', 'ana', ['n2'])],
    );
    await worker.tick(() => now);
    expect(store.dismissClaimed).toHaveBeenCalledWith(
      ['e2'],
      'Read in VRMS or turned off',
    );
    expect(settled.map((s) => [s.id, s.update.status])).toEqual([
      ['e1', 'PENDING'],
    ]);
  });

  it('retries an SMTP 4xx answer and fails a 5xx one at once (AC-25)', async () => {
    const soft = setup([mail('e1', 'ana', ['n1'])], reply(202), () =>
      Promise.resolve({
        kind: 'answer',
        status: 421,
        error: 'ECONNECTION',
        included: ['n1'],
      }),
    );
    await soft.worker.tick(() => now);
    expect(soft.settled[0].update).toMatchObject({
      status: 'PENDING',
      lastStatusCode: 421,
    });

    const hard = setup([mail('e1', 'ana', ['n1'])], reply(202), () =>
      Promise.resolve({
        kind: 'answer',
        status: 550,
        error: 'EENVELOPE',
        included: ['n1'],
      }),
    );
    await hard.worker.tick(() => now);
    expect(hard.settled[0].update).toMatchObject({
      status: 'FAILED',
      lastStatusCode: 550,
    });
  });

  it('retries a timeout or a refused connection (AC-25)', async () => {
    const { worker, settled } = setup(
      [mail('e1', 'ana', ['n1'])],
      reply(202),
      () =>
        Promise.resolve({
          kind: 'no_answer',
          error: 'ETIMEDOUT',
          included: ['n1'],
        }),
    );
    await worker.tick(() => now);
    expect(settled[0].update).toMatchObject({
      status: 'PENDING',
      lastError: 'ETIMEDOUT',
    });
  });
});

// covers: spec 0035 AC-19 and AC-22 (the worker's push branch)
describe('DeliveryWorker push branch (spec 0035)', () => {
  const pushRow = (id: string) =>
    claimed({
      id,
      kind: 'NOTIFICATION_PUSH',
      payload: { notificationId: `n-${id}`, recipientUserId: 'u1' },
      repairTicketId: null,
    });
  const noHttp = () => Promise.reject(new Error('no HTTP for a push'));

  it('sends each push row on its own and marks it sent', async () => {
    const { worker, push, settled, fetchFn } = setup(
      [pushRow('p1'), pushRow('p2')],
      noHttp,
    );
    const result = await worker.tick(() => now);
    expect(push.send).toHaveBeenCalledTimes(2);
    expect(push.send).toHaveBeenCalledWith('p1', {
      notificationId: 'n-p1',
      recipientUserId: 'u1',
    });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(settled.map((s) => [s.id, s.update.status])).toEqual([
      ['p1', 'SENT'],
      ['p2', 'SENT'],
    ]);
    expect(result.sent).toBe(2);
  });

  it('dismisses a push with nothing left to send', async () => {
    const { worker, store, settled } = setup(
      [pushRow('p1')],
      noHttp,
      undefined,
      [],
      () => Promise.resolve({ kind: 'nothing' }),
    );
    await worker.tick(() => now);
    expect(store.dismissClaimed).toHaveBeenCalledWith(
      ['p1'],
      'Read in VRMS, turned off or no phone',
    );
    expect(settled).toEqual([]);
  });

  it('retries a push Expo did not take, under the retry rule', async () => {
    const { worker, settled } = setup(
      [pushRow('p1')],
      noHttp,
      undefined,
      [],
      () =>
        Promise.resolve({ kind: 'no_answer', error: 'MessageRateExceeded' }),
    );
    await worker.tick(() => now);
    expect(settled[0].update).toMatchObject({
      status: 'PENDING',
      lastError: 'MessageRateExceeded',
    });
  });
});
