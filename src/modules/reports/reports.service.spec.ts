import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  buildAbility,
  type AppAbility,
} from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import type { PrismaService } from '../../shared/prisma.service';
import type { SettingsService } from '../../settings/settings.service';
import { ReportsService } from './reports.service';

const ME = '11111111-1111-4111-8111-111111111111';
const ability = (...keys: PermissionKey[]): AppAbility =>
  buildAbility(ME, new Set(keys));

function setup(rows: unknown[] = [], total = 0) {
  const calls: string[] = [];
  const tx = {
    $executeRaw: jest.fn((strings: TemplateStringsArray) => {
      calls.push(strings.join(''));
      return Promise.resolve(0);
    }),
    $queryRaw: jest.fn((strings: TemplateStringsArray) => {
      const text = strings.join('?');
      calls.push(text);
      if (text.includes('COUNT(*)::int AS n FROM'))
        return Promise.resolve([{ n: total }]);
      if (text.includes('AS "overdue"')) {
        return Promise.resolve([
          {
            overdue: total,
            avgDaysOverdue: 2.5,
            oldestDays: 9,
            criticalOrHigh: 1,
          },
        ]);
      }
      return Promise.resolve(rows);
    }),
  };
  const transaction = jest.fn(
    (fn: (t: typeof tx) => Promise<unknown>, options: unknown) => {
      void options;
      return fn(tx);
    },
  );
  const service = new ReportsService(
    { $transaction: transaction } as unknown as PrismaService,
    { get: () => 24 } as unknown as SettingsService,
  );
  return { service, transaction, calls };
}

describe('ReportsService', () => {
  it('lists only the reports the caller can run, with their columns', () => {
    const { service } = setup();
    expect(service.catalog(ability())).toEqual([]);
    const list = service.catalog(ability('reports.view'));
    expect(list.map((r) => r.key)).toEqual([
      'active-repairs',
      'overdue-tickets',
      'repair-tickets',
      'completed-repairs',
      'repairs-per-vehicle',
      'outsourced-repairs',
    ]);
    const overdue = list[1];
    expect(overdue.columns.map((c) => c.id)).toContain('daysOverdue');
    expect(overdue.frequencies).toEqual(['DAILY']);
  });

  it('answers 404 for an unknown key and 403 without reports.view', async () => {
    const { service } = setup();
    await expect(
      service.preview('nope', {}, ability('reports.view'), ME),
    ).rejects.toThrow(NotFoundException);
    await expect(
      service.preview('overdue-tickets', {}, ability('ticket.view_all'), ME),
    ).rejects.toThrow(ForbiddenException);
  });

  it('reads in one RepeatableRead transaction whose first statement is READ ONLY', async () => {
    const { service, transaction, calls } = setup(
      [
        {
          plate: 'ABC 123',
          ticketId: 'R-1',
          garage: 'Marikina',
          status: 'IN_PROGRESS',
          priority: 'HIGH',
          mechanics: null,
          dueDate: new Date('2026-12-01T00:00:00Z'),
          daysOverdue: 4.5,
          dueSource: 'Automatic',
          outsideShop: null,
        },
      ],
      1,
    );
    const out = await service.preview(
      'overdue-tickets',
      { cols: 'ticketId,daysOverdue' },
      ability('reports.view', 'ticket.view_all'),
      ME,
    );

    expect(transaction.mock.calls[0][1]).toEqual({
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
    expect(calls[0]).toContain('SET TRANSACTION READ ONLY');
    expect(out.total).toBe(1);
    expect(out.columns.map((c) => c.id)).toEqual(['ticketId', 'daysOverdue']);
    expect(out.rows).toEqual([{ ticketId: 'R-1', daysOverdue: 4.5 }]);
    expect(out.summary.find((s) => s.id === 'overdue')?.value).toBe(1);
    expect(out.summary.find((s) => s.id === 'avgDaysOverdue')?.value).toBe(2.5);
  });

  it('skips the page query when nothing matches', async () => {
    const { service, calls } = setup([], 0);
    const out = await service.preview(
      'overdue-tickets',
      {},
      ability('reports.view', 'ticket.view_all'),
      ME,
    );
    expect(out.rows).toEqual([]);
    expect(calls.some((c) => c.includes('LIMIT'))).toBe(false);
  });
});
