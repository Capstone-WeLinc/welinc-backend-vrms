import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  buildAbility,
  type AppAbility,
} from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import { EMPTY_TICKET_ROLLUP } from './analytics-numbers';
import { AnalyticsNumbersService } from './analytics-numbers.service';

const ME = '11111111-1111-4111-8111-111111111111';
const now = new Date('2026-12-08T06:00:00.000Z');

const ability = (...keys: PermissionKey[]): AppAbility =>
  buildAbility(ME, new Set(keys));

function setup(settings = new FakeSettings()) {
  const executed: string[] = [];
  const tx = {
    $executeRaw: jest.fn((strings: TemplateStringsArray) => {
      executed.push(strings.join(''));
      return Promise.resolve(0);
    }),
    $queryRaw: jest.fn(() => Promise.resolve([])),
  };
  const transaction = jest.fn(
    (fn: (t: typeof tx) => Promise<unknown>, options: unknown) => {
      void options;
      return fn(tx);
    },
  );
  const service = new AnalyticsNumbersService(
    { $transaction: transaction } as unknown as PrismaService,
    settings,
  );
  return { service, tx, transaction, executed };
}

describe('AnalyticsNumbersService rules (spec 0043)', () => {
  it('runs in one read-only RepeatableRead transaction and returns all 7 numbers for Admin', async () => {
    const { service, transaction, executed } = setup();
    const admin = ability(
      'analytics.view',
      'ticket.view_all',
      'ticket.costs.view',
      'ticket.outsource.costs',
    );
    const res = await service.numbers({}, admin, ME, now);

    expect(transaction.mock.calls[0][1]).toEqual({
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
    expect(executed[0]).toContain('SET TRANSACTION READ ONLY');
    expect(res.minRepairs).toBe(5);
    expect(res.period).toEqual({
      from: '2026-06-01',
      to: '2026-12-01',
      previousFrom: '2025-12-01',
      previousTo: '2026-06-01',
    });
    expect(res.numbers.map((n) => n.key)).toEqual([
      'closed',
      'days',
      'ontime',
      'spend',
      'repeat',
      'first',
      'replaced',
      'ai',
    ]);
  });

  it('omits spend without ticket.costs.view and answers 403 on numbers/spend (AC-15)', async () => {
    const { service } = setup();
    const noCosts = ability('analytics.view', 'ticket.view_all');

    const list = await service.numbers({}, noCosts, ME, now);
    expect(list.numbers.map((n) => n.key)).not.toContain('spend');

    await expect(
      service.number('spend', {}, noCosts, ME, now),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('sets parts to null on numbers/spend without ticket.outsource.costs (AC-15)', async () => {
    const { service } = setup();
    const noShopCosts = ability(
      'analytics.view',
      'ticket.view_all',
      'ticket.costs.view',
    );
    const detail = await service.number('spend', {}, noShopCosts, ME, now);
    expect(detail.series.every((p) => p.parts === null)).toBe(true);

    const withShopCosts = ability(
      'analytics.view',
      'ticket.view_all',
      'ticket.costs.view',
      'ticket.outsource.costs',
    );
    const split = await service.number('spend', {}, withShopCosts, ME, now);
    expect(split.series[0]?.parts).toEqual({ parts: 0, labour: 0, outside: 0 });
  });

  it('omits ai and answers 403 MODULE_DISABLED on numbers/ai while AI is off (AC-16)', async () => {
    const settings = new FakeSettings({ 'module.ai': false });
    const { service } = setup(settings);
    const admin = ability(
      'analytics.view',
      'ticket.view_all',
      'ticket.costs.view',
    );

    const list = await service.numbers({}, admin, ME, now);
    expect(list.numbers.map((n) => n.key)).not.toContain('ai');

    const err = await service
      .number('ai', {}, admin, ME, now)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'MODULE_DISABLED',
      module: 'ai',
    });
  });

  it('answers 404 for an unknown key and 400 BAD_FILTER or BAD_PERIOD for bad query inputs', async () => {
    const { service } = setup();
    const admin = ability('analytics.view', 'ticket.view_all');

    await expect(
      service.number('unknown', {}, admin, ME, now),
    ).rejects.toBeInstanceOf(NotFoundException);

    const badGarage = await service
      .numbers({ garageId: 'not-a-uuid' }, admin, ME, now)
      .catch((e: unknown) => e);
    expect(badGarage).toBeInstanceOf(BadRequestException);
    expect((badGarage as BadRequestException).getResponse()).toMatchObject({
      code: 'BAD_FILTER',
    });

    const badCategory = await service
      .number('days', { categoryId: '123' }, admin, ME, now)
      .catch((e: unknown) => e);
    expect(badCategory).toBeInstanceOf(BadRequestException);
    expect((badCategory as BadRequestException).getResponse()).toMatchObject({
      code: 'BAD_FILTER',
    });

    const badPeriod = await service
      .numbers({ period: 'yesterday' }, admin, ME, now)
      .catch((e: unknown) => e);
    expect(badPeriod).toBeInstanceOf(BadRequestException);
    expect((badPeriod as BadRequestException).getResponse()).toMatchObject({
      code: 'BAD_PERIOD',
    });
  });

  it('attaches repeatDays only to first and replaced, and guides only to ai', async () => {
    const { service } = setup();
    const admin = ability(
      'analytics.view',
      'ticket.view_all',
      'ticket.costs.view',
    );

    const first = await service.number('first', {}, admin, ME, now);
    expect(first.repeatDays).toBe(30);
    expect(first.guides).toBeUndefined();

    // Spec 0051, AC-32: and to replaced, with its own lists; a total always has a value
    const replaced = await service.number('replaced', {}, admin, ME, now);
    expect(replaced).toMatchObject({
      value: 0,
      previous: 0,
      repeatDays: 30,
      models: [],
      topParts: [],
      keepOnHand: [],
      lumpSumRepairs: 0,
      keepOnHandLumpSumRepairs: 0,
    });

    const ai = await service.number('ai', {}, admin, ME, now);
    expect(ai.guides).toEqual([]);
    expect(ai.trucks).toEqual([]);
    expect(ai.repeatDays).toBeUndefined();

    const days = await service.number('days', {}, admin, ME, now);
    expect(days.repeatDays).toBeUndefined();
    expect(days.guides).toBeUndefined();
  });
  it('adds models to repeat only: worst first, too few last, same rule as the headline (spec 0051, AC-20)', async () => {
    const { service, tx } = setup();
    const admin = ability('analytics.view', 'ticket.view_all');
    const rollup = (tickets: number, repeatTickets: number) => ({
      ...EMPTY_TICKET_ROLLUP,
      tickets,
      repeatTickets,
    });
    // windows, current steps, previous steps, garages, issue types, trucks, then models
    for (let i = 0; i < 6; i++) tx.$queryRaw.mockResolvedValueOnce([]);
    (tx.$queryRaw as jest.Mock).mockResolvedValueOnce([
      { key: 'a', label: 'Isuzu Few', trucks: 1, ...rollup(3, 2) },
      { key: 'b', label: 'Isuzu Forward FRR', trucks: 4, ...rollup(6, 2) },
      { key: 'c', label: 'Hino 300', trucks: 2, ...rollup(10, 5) },
    ]);
    const repeat = await service.number('repeat', {}, admin, ME, now);
    expect(repeat.models).toEqual([
      {
        key: 'c',
        label: 'Hino 300',
        trucks: 2,
        value: 50,
        sample: 10,
        count: 5,
      },
      {
        key: 'b',
        label: 'Isuzu Forward FRR',
        trucks: 4,
        value: (2 / 6) * 100,
        sample: 6,
        count: 2,
      },
      {
        key: 'a',
        label: 'Isuzu Few',
        trucks: 1,
        value: null,
        sample: 3,
        count: 2,
      },
    ]);

    const days = await service.number('days', {}, admin, ME, now);
    expect(days.models).toBeUndefined();
  });

  it('answers choices with models and accepts a model key on numbers (spec 0051, AC-18)', async () => {
    const { service, tx } = setup();
    const admin = ability('analytics.view', 'ticket.view_all');
    tx.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'isuzu forward frr', name: 'Isuzu Forward FRR', trucks: 3 },
      ] as never);
    const choices = await service.choices(admin, ME);
    expect(choices.models).toEqual([
      { id: 'isuzu forward frr', name: 'Isuzu Forward FRR', trucks: 3 },
    ]);
    await expect(
      service.numbers({ model: ' Isuzu Forward FRR ' }, admin, ME, now),
    ).resolves.toBeDefined();
    await expect(
      service.numbers({ model: 5 as unknown as string }, admin, ME, now),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
