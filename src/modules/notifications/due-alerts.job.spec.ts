import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import { DueAlertsJob } from './due-alerts.job';
import { FakeNotifications } from './notifications.fake';

// covers: spec 0049 AC-14 and AC-19 (the due alerts leave On hold out; hold.late once per hold)

const NOW = new Date('2026-12-10T02:00:00.000Z');
const sqlOf = (strings: TemplateStringsArray) => strings.join('?');

function setup(opts: { lateHolds?: object[]; claim?: boolean } = {}) {
  const sql: string[] = [];
  const tx = {
    $queryRaw: jest.fn((strings: TemplateStringsArray) => {
      sql.push(sqlOf(strings));
      return Promise.resolve(opts.claim === false ? [] : [{ id: 'h1' }]);
    }),
  };
  const prisma = {
    $queryRaw: jest.fn(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = sqlOf(strings);
        sql.push(text);
        if (text.includes('FROM ticket_holds h')) {
          return Promise.resolve(opts.lateHolds ?? []);
        }
        // The due date select: remember which statuses it alerts
        sql.push(`statuses=${JSON.stringify(values[0])}`);
        return Promise.resolve([]);
      },
    ),
    $transaction: jest.fn((run: (t: typeof tx) => unknown) => run(tx)),
  };
  const notifications = new FakeNotifications();
  const job = new DueAlertsJob(
    prisma as unknown as PrismaService,
    new FakeSettings(),
    notifications.asService(),
  );
  return { job, sql, notifications };
}

describe('DueAlertsJob and holds', () => {
  it('never alerts ticket.due_soon or ticket.overdue for On hold', async () => {
    const { job, sql } = setup();
    await job.run(NOW);
    const statuses = sql.find((s) => s.startsWith('statuses='))!;
    expect(statuses).not.toContain('ON_HOLD');
    expect(statuses).toContain('IN_PROGRESS');
  });

  it('sends hold.late once for an open hold past its date, stamping it', async () => {
    const { job, sql, notifications } = setup({
      lateHolds: [
        {
          id: 'h1',
          ticketId: 't1',
          expectedAt: new Date('2026-12-08T00:00:00.000Z'),
          reasonCode: 'parts',
        },
      ],
    });
    await expect(job.run(NOW)).resolves.toBe(1);
    expect(notifications.calls[0].events).toEqual([
      {
        type: 'hold.late',
        ticketId: 't1',
        data: { expectedAt: '2026-12-08T00:00:00.000Z', reasonCode: 'parts' },
      },
    ]);
    const claim = sql.find((s) => s.includes('UPDATE ticket_holds'))!;
    expect(claim).toContain('parts_late_notified_at IS NULL');
    expect(claim).toContain('ended_at IS NULL');
    // The select reads only open holds not yet told, on On hold tickets
    const select = sql.find((s) => s.includes('FROM ticket_holds h'))!;
    expect(select).toContain("t.repair_status = 'ON_HOLD'");
    expect(select).toContain('h.parts_late_notified_at IS NULL');
  });

  it('sends nothing when another run claimed it first', async () => {
    const { job, notifications } = setup({
      lateHolds: [
        { id: 'h1', ticketId: 't1', expectedAt: NOW, reasonCode: 'tool' },
      ],
      claim: false,
    });
    await expect(job.run(NOW)).resolves.toBe(0);
    expect(notifications.calls).toEqual([]);
  });
});
