import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../config/env';
import { FakeSettings } from '../../../settings/settings.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import type { NotificationsService } from '../notifications.service';
import {
  EXPO_SEND_URL,
  readReceipts,
  readTickets,
  sendExpoMessages,
} from './expo-push';
import { PushDevicesService } from './push-devices.service';
import { PushReceiptsJob, receiptEffect } from './push-receipts.job';
import { outcomeOf, PushSender, pushMessage, pushPayload } from './push.sender';

// covers: spec 0035 AC-18 (device register and unregister), AC-19 (the push and its skip rules),
// AC-22 (DeviceNotRegistered, retries, receipts), AC-23 (no token, no push)

const config = (token: string | undefined) =>
  ({ get: () => token }) as unknown as ConfigService<Env, true>;

const json = (status: number, body: unknown) => () =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

describe('Expo push answers', () => {
  it('reads one ticket per message, an error by its code', () => {
    const body = {
      data: [
        { status: 'ok', id: 't1' },
        {
          status: 'error',
          message: 'gone',
          details: { error: 'DeviceNotRegistered' },
        },
      ],
    };
    expect(readTickets(body, 3)).toEqual([
      { status: 'ok', id: 't1' },
      { status: 'error', error: 'DeviceNotRegistered' },
      { status: 'error', error: 'NoTicket' },
    ]);
  });

  it('reads receipts by id and leaves out ones not ready yet', () => {
    const receipts = readReceipts({
      data: {
        r1: { status: 'ok' },
        r2: { status: 'error', details: { error: 'MessageRateExceeded' } },
      },
    });
    expect(receipts.get('r1')).toEqual({ status: 'ok' });
    expect(receipts.get('r2')).toEqual({
      status: 'error',
      error: 'MessageRateExceeded',
    });
    expect(receipts.has('r3')).toBe(false);
  });

  it('sends with the access token and hands a refused request to the retry rule', async () => {
    const fetchFn = jest.fn(json(503, { error: 'busy' }));
    const answer = await sendExpoMessages(fetchFn, 'secret', [
      pushMessage('ExponentPushToken[a]', {
        id: 'n1',
        title: 'T',
        message: 'M',
        repairTicketId: 'r1',
      }),
    ]);
    expect(answer).toEqual({ kind: 'answer', status: 503, error: 'busy' });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(EXPO_SEND_URL);
    expect((init.headers as Record<string, string>).authorization).toBe(
      'Bearer secret',
    );
  });

  it('builds the message from the frozen item text, ids as data, on the repairs channel', () => {
    expect(
      pushMessage('ExpoPushToken[x]', {
        id: 'n1',
        title: 'Assigned',
        message: 'NBC 1234',
        repairTicketId: null,
      }),
    ).toEqual({
      to: 'ExpoPushToken[x]',
      title: 'Assigned',
      body: 'NBC 1234',
      data: { system: 'vrms', notificationId: 'n1', ticketId: null },
      channelId: 'repairs',
      sound: 'default',
      priority: 'high',
    });
  });

  it('retries on any ticket error except DeviceNotRegistered', () => {
    expect(
      outcomeOf([
        { status: 'ok', id: 'a' },
        { status: 'error', error: 'DeviceNotRegistered' },
      ]),
    ).toEqual({
      kind: 'answer',
      status: 200,
      error: null,
    });
    expect(
      outcomeOf([{ status: 'error', error: 'MessageRateExceeded' }]),
    ).toEqual({
      kind: 'no_answer',
      error: 'MessageRateExceeded',
    });
  });

  it('reads a payload only with both ids', () => {
    expect(pushPayload({ notificationId: 'n', recipientUserId: 'u' })).toEqual({
      notificationId: 'n',
      recipientUserId: 'u',
    });
    expect(pushPayload({ notificationId: 'n' })).toBeNull();
  });
});

describe('PushSender', () => {
  const item = {
    id: 'n1',
    type: 'ticket.assigned',
    title: 'T',
    message: 'M',
    repairTicketId: 'r1',
  };

  function build(
    over: {
      token?: string;
      item?: unknown;
      person?: unknown;
      choice?: unknown;
      devices?: { id: string; expoToken: string }[];
      fetchFn?: jest.Mock;
    } = {},
  ) {
    const createMany = jest.fn((args: unknown) => args);
    const updateMany = jest.fn((args: unknown) => args);
    const findMany = jest.fn(() =>
      Promise.resolve(
        over.devices ?? [{ id: 'd1', expoToken: 'ExponentPushToken[1]' }],
      ),
    );
    const prisma = {
      notification: {
        findFirst: jest.fn(() =>
          Promise.resolve('item' in over ? over.item : item),
        ),
      },
      vrmsPerson: {
        findUnique: jest.fn(() =>
          Promise.resolve(
            'person' in over ? over.person : { isActive: true, deleted: false },
          ),
        ),
      },
      notificationPreference: {
        findUnique: jest.fn(() => Promise.resolve(over.choice ?? null)),
      },
      pushDevice: { findMany, updateMany },
      pushSend: { createMany },
      $transaction: jest.fn((ops: unknown[]) => Promise.resolve(ops)),
    };
    const fetchFn =
      over.fetchFn ??
      jest.fn(json(200, { data: [{ status: 'ok', id: 'ticket-1' }] }));
    const sender = new PushSender(
      prisma as unknown as PrismaService,
      new FakeSettings(),
      config('token' in over ? over.token : 'secret'),
      fetchFn,
    );
    return { sender, prisma, fetchFn, createMany, updateMany, findMany };
  }
  const payload = { notificationId: 'n1', recipientUserId: 'u1' };

  it('sends to every enabled phone and records each send', async () => {
    const { sender, createMany, findMany } = build();
    await expect(sender.send('del1', payload)).resolves.toEqual({
      kind: 'answer',
      status: 200,
      error: null,
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          deliveryId: 'del1',
          pushDeviceId: 'd1',
          expoTicketId: 'ticket-1',
          status: 'SENT',
          error: null,
        },
      ],
    });
    // A retry skips the phones already reached
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          disabledAt: null,
          sends: {
            none: { deliveryId: 'del1', status: { in: ['SENT', 'DELIVERED'] } },
          },
        }) as unknown,
      }),
    );
  });

  it.each([
    ['no access token', { token: undefined }],
    ['a read or deleted item', { item: null }],
    ['an inactive person', { person: { isActive: false, deleted: false } }],
    [
      'Push turned off for the type',
      { choice: { inApp: null, email: null, push: false } },
    ],
    ['no phone', { devices: [] }],
  ])('sends nothing with %s', async (_name, over) => {
    const { sender, fetchFn } = build(over);
    await expect(sender.send('del1', payload)).resolves.toEqual({
      kind: 'nothing',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('disables a phone Expo calls DeviceNotRegistered', async () => {
    const { sender, updateMany, createMany } = build({
      devices: [
        { id: 'd1', expoToken: 'ExponentPushToken[1]' },
        { id: 'd2', expoToken: 'ExponentPushToken[2]' },
      ],
      fetchFn: jest.fn(
        json(200, {
          data: [
            { status: 'ok', id: 't1' },
            { status: 'error', details: { error: 'DeviceNotRegistered' } },
          ],
        }),
      ),
    });
    await expect(sender.send('del1', payload)).resolves.toMatchObject({
      status: 200,
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['d2'] } },
        data: expect.objectContaining({
          disabledReason: 'DeviceNotRegistered',
        }) as unknown,
      }),
    );
    expect(createMany.mock.calls[0][0]).toMatchObject({
      data: [
        { status: 'SENT' },
        { status: 'REFUSED', error: 'DeviceNotRegistered', expoTicketId: null },
      ],
    });
  });

  it('records nothing and retries when Expo refuses the whole request', async () => {
    const { sender, createMany } = build({
      fetchFn: jest.fn(json(429, { error: 'TOO_MANY' })),
    });
    await expect(sender.send('del1', payload)).resolves.toEqual({
      kind: 'answer',
      status: 429,
      error: 'TOO_MANY',
    });
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe('PushReceiptsJob', () => {
  it('maps a receipt to its send status and the phone disable', () => {
    expect(receiptEffect({ status: 'ok' })).toEqual({
      status: 'DELIVERED',
      error: null,
      disableDevice: false,
    });
    expect(
      receiptEffect({ status: 'error', error: 'DeviceNotRegistered' }),
    ).toEqual({
      status: 'FAILED',
      error: 'DeviceNotRegistered',
      disableDevice: true,
    });
    expect(
      receiptEffect({ status: 'error', error: 'MessageTooBig' }).disableDevice,
    ).toBe(false);
  });

  it('checks sends between 15 minutes and 24 hours old and writes their receipts', async () => {
    const now = new Date('2026-12-03T02:00:00Z');
    const update = jest.fn((args: unknown) => Promise.resolve(args));
    const updateMany = jest.fn((args: unknown) => args);
    const findMany = jest.fn(() =>
      Promise.resolve([
        { id: 's1', expoTicketId: 'r1', pushDeviceId: 'd1' },
        { id: 's2', expoTicketId: 'r2', pushDeviceId: 'd2' },
        { id: 's3', expoTicketId: 'r3', pushDeviceId: 'd3' },
      ]),
    );
    const prisma = {
      pushSend: { findMany, update },
      pushDevice: { updateMany },
      $transaction: jest.fn((ops: unknown[]) => Promise.all(ops)),
    };
    const fetchFn = jest.fn(
      json(200, {
        data: {
          r1: { status: 'ok' },
          r2: { status: 'error', details: { error: 'DeviceNotRegistered' } },
        },
      }),
    );
    const job = new PushReceiptsJob(
      prisma as unknown as PrismaService,
      config('secret'),
      fetchFn,
    );
    await expect(job.run(now)).resolves.toBe(2);
    expect(findMany.mock.calls[0]).toEqual([
      expect.objectContaining({
        where: {
          status: 'SENT',
          expoTicketId: { not: null },
          createdAt: {
            gte: new Date('2026-12-02T02:00:00Z'),
            lte: new Date('2026-12-03T01:45:00Z'),
          },
        },
      }),
    ]);
    expect(update).toHaveBeenCalledWith({
      where: { id: 's1' },
      data: { status: 'DELIVERED', error: null, checkedAt: now },
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'd2', disabledAt: null },
      data: { disabledAt: now, disabledReason: 'DeviceNotRegistered' },
    });
    // r3 has no receipt yet: untouched until the next run
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('does nothing without the access token', async () => {
    const findMany = jest.fn();
    const job = new PushReceiptsJob(
      { pushSend: { findMany } } as unknown as PrismaService,
      config(undefined),
      jest.fn(),
    );
    await expect(job.run()).resolves.toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('PushDevicesService', () => {
  function build(pushAvailable = true) {
    const upsert = jest.fn(() => Promise.resolve({ id: 'd1' }));
    const deleteMany = jest.fn(() => Promise.resolve({ count: 0 }));
    const findFirst = jest.fn(() => Promise.resolve(null));
    const service = new PushDevicesService(
      {
        pushDevice: { upsert, deleteMany, findFirst },
      } as unknown as PrismaService,
      { pushAvailable } as NotificationsService,
    );
    return { service, upsert, deleteMany, findFirst };
  }

  it('registers a token to the caller, clearing a disable, and still answers with push off (AC-23)', async () => {
    const { service, upsert } = build(false);
    await expect(
      service.register('u1', {
        expoToken: 'ExponentPushToken[1]',
        platform: 'android',
      }),
    ).resolves.toEqual({ id: 'd1', pushAvailable: false });
    const args = (upsert.mock.calls[0] as unknown[])[0] as {
      where: unknown;
      update: Record<string, unknown>;
    };
    expect(args.where).toEqual({ expoToken: 'ExponentPushToken[1]' });
    expect(args.update).toMatchObject({
      authUserId: 'u1',
      disabledAt: null,
      disabledReason: null,
    });
  });

  it("unregisters only the caller's own row (AC-18)", async () => {
    const { service, deleteMany } = build();
    await service.unregister('u1', 'ExponentPushToken[1]');
    expect(deleteMany).toHaveBeenCalledWith({
      where: { expoToken: 'ExponentPushToken[1]', authUserId: 'u1' },
    });
  });

  it('counts only enabled phones for the web Push column (AC-23a)', async () => {
    const { service, findFirst } = build();
    await expect(service.hasDevice('u1')).resolves.toBe(false);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { authUserId: 'u1', disabledAt: null },
      }),
    );
  });
});
