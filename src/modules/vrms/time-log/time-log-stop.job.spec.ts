import { PrismaService } from '../../../shared/prisma.service';
import { FakeNotifications } from '../../notifications/notifications.fake';
import { capReason, TimeLogStopJob } from './time-log-stop.job';
import { fakeTimeEntries } from './time-entries.fake';
import { capAt } from './time-rules';

// covers: spec 0039 AC-17

const at = (time: string) => new Date(`2026-12-08T${time}:00+08:00`);
const rules = { shiftEndMinutes: 17 * 60, overtimeHours: 3 };
const people = { m1: { name: 'Ana', authUserId: 'user-ana' } };

describe('the auto stop job', () => {
  function setup(startedAt: Date) {
    const timeEntry = fakeTimeEntries(
      [
        {
          repairTicketId: 'T',
          mechanicId: 'm1',
          startedAt,
          capAt: capAt(startedAt, rules),
        },
      ],
      people,
    );
    const audit = jest.fn().mockResolvedValue({});
    const tx = { timeEntry, auditLog: { create: audit } };
    const prisma = {
      timeEntry,
      $transaction: (work: (t: typeof tx) => unknown) => work(tx),
    } as unknown as PrismaService;
    const notifications = new FakeNotifications();
    const job = new TimeLogStopJob(prisma, notifications.asService());
    return { job, rows: timeEntry.rows, audit, notifications };
  }

  it('ends a day clock at 17:00 with an audit row and a push to its person', async () => {
    const { job, rows, audit, notifications } = setup(at('08:00'));
    await expect(job.run(at('16:59'))).resolves.toBe(0);
    await expect(job.run(at('17:03'))).resolves.toBe(1);
    expect(rows[0]).toMatchObject({
      endedAt: at('17:00'),
      endReason: 'SHIFT_END',
      endSource: 'SYSTEM',
    });
    expect(audit.mock.calls[0]).toMatchObject([
      { data: { action: 'TIME_AUTO_STOPPED', repairTicketId: 'T' } },
    ]);
    expect(notifications.calls[0].events).toEqual([
      {
        type: 'timelog.auto_stopped',
        ticketId: 'T',
        data: { recipientUserId: 'user-ana', stoppedAt: '17:00' },
      },
    ]);
    await expect(job.run(at('17:04'))).resolves.toBe(0);
  });

  it('ends an evening clock after the overtime limit', async () => {
    const start = new Date(at('18:00').getTime() + 1234);
    const { job, rows } = setup(start);
    await job.run(at('22:00'));
    expect(rows[0]).toMatchObject({ endReason: 'OVERTIME_CAP' });
    expect(rows[0].endedAt?.getTime()).toBe(start.getTime() + 3 * 3_600_000);
  });

  it('keeps the cap it started with, whatever the settings say later', () => {
    expect(capReason(capAt(at('08:00'), rules))).toBe('SHIFT_END');
  });
});
