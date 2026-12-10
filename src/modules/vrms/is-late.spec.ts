import { BadRequestException } from '@nestjs/common';
import { OutsourcedJobState, RepairStatus } from '@prisma/client';
import {
  isLate,
  LATE_OPEN_STATUSES,
  lateShopJob,
  lateTicketWhere,
  notLateTicketWhere,
  REPAIR_STAGES,
  stageWhere,
} from './is-late';

const NOW = new Date('2026-12-10T04:00:00.000Z');
const PAST = new Date('2026-12-10T03:59:59.000Z');
const FUTURE = new Date('2026-12-10T04:00:01.000Z');

describe('isLate and lateTicketWhere (spec 0047, AC-8)', () => {
  it.each(LATE_OPEN_STATUSES)(
    'marks %s late when dueAt is strictly before now',
    (repairStatus) => {
      expect(isLate({ repairStatus, dueAt: PAST }, NOW)).toBe(true);
      expect(isLate({ repairStatus, dueAt: NOW }, NOW)).toBe(false);
      expect(isLate({ repairStatus, dueAt: FUTURE }, NOW)).toBe(false);
      expect(isLate({ repairStatus, dueAt: null }, NOW)).toBe(false);
    },
  );

  it.each([
    RepairStatus.PENDING_APPROVAL,
    RepairStatus.CLOSED,
    RepairStatus.CANCELLED,
  ])('never marks %s late even past dueAt or shop expectedAt', (status) => {
    expect(
      isLate(
        {
          repairStatus: status,
          dueAt: PAST,
          outsourcedJobs: [
            { state: OutsourcedJobState.AT_SHOP, expectedAt: PAST },
          ],
        },
        NOW,
      ),
    ).toBe(false);
  });

  it('marks an open non-pending ticket late when its active AT_SHOP job is past expectedAt', () => {
    const job = { state: OutsourcedJobState.AT_SHOP, expectedAt: PAST };
    expect(
      isLate(
        {
          repairStatus: RepairStatus.OUTSOURCED,
          dueAt: FUTURE,
          outsourcedJobs: [job],
        },
        NOW,
      ),
    ).toBe(true);
    expect(
      lateShopJob(
        {
          repairStatus: RepairStatus.OUTSOURCED,
          outsourcedJobs: [job],
        },
        NOW,
      ),
    ).toBe(job);
  });

  it('ignores non-AT_SHOP jobs or AT_SHOP jobs not yet past expectedAt', () => {
    expect(
      isLate(
        {
          repairStatus: RepairStatus.OUTSOURCED,
          dueAt: null,
          outsourcedJobs: [
            { state: OutsourcedJobState.AWAITING_APPROVAL, expectedAt: PAST },
            { state: OutsourcedJobState.CLOSED, expectedAt: PAST },
            { state: OutsourcedJobState.AT_SHOP, expectedAt: NOW },
          ],
        },
        NOW,
      ),
    ).toBe(false);
  });

  it('builds matching Prisma wheres for late and not-late tickets', () => {
    expect(lateTicketWhere(NOW)).toEqual({
      repairStatus: { in: LATE_OPEN_STATUSES },
      OR: [
        { dueAt: { lt: NOW } },
        {
          outsourcedJobs: {
            some: {
              state: OutsourcedJobState.AT_SHOP,
              expectedAt: { lt: NOW },
            },
          },
        },
      ],
    });
    expect(notLateTicketWhere(NOW)).toEqual({
      OR: [{ dueAt: null }, { dueAt: { gte: NOW } }],
      outsourcedJobs: {
        none: {
          state: OutsourcedJobState.AT_SHOP,
          expectedAt: { lt: NOW },
        },
      },
    });
  });
});

describe('stageWhere (spec 0047 pulse bar filters)', () => {
  it('supports every pulse stage and excludes late tickets from the three Admin pulse stages', () => {
    expect(REPAIR_STAGES).toEqual([
      'waiting',
      'working',
      'signoff',
      'noMechanic',
      'notStarted',
      'inRepair',
      'onHold',
      'outside',
    ]);
    expect(stageWhere('waiting', NOW)).toEqual({
      repairStatus: { in: [RepairStatus.OPEN, RepairStatus.ASSIGNED] },
      ...notLateTicketWhere(NOW),
    });
    expect(stageWhere('working', NOW)).toEqual({
      repairStatus: {
        in: [
          RepairStatus.IN_PROGRESS,
          RepairStatus.ON_HOLD,
          RepairStatus.OUTSOURCED,
        ],
      },
      ...notLateTicketWhere(NOW),
    });
    expect(stageWhere('signoff', NOW)).toEqual({
      repairStatus: RepairStatus.FOR_VERIFICATION,
      ...notLateTicketWhere(NOW),
    });
    expect(stageWhere('noMechanic', NOW)).toEqual({
      repairStatus: RepairStatus.OPEN,
    });
    expect(stageWhere('notStarted', NOW)).toEqual({
      repairStatus: RepairStatus.ASSIGNED,
    });
    expect(stageWhere('inRepair', NOW)).toEqual({
      repairStatus: RepairStatus.IN_PROGRESS,
    });
    expect(stageWhere('onHold', NOW)).toEqual({
      repairStatus: RepairStatus.ON_HOLD,
    });
    expect(stageWhere('outside', NOW)).toEqual({
      repairStatus: RepairStatus.OUTSOURCED,
    });
  });

  it('throws 400 BadRequestException on an unknown stage', () => {
    expect(() => stageWhere('bogus', NOW)).toThrow(BadRequestException);
  });
});
