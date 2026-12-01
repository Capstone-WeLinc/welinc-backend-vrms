import { OutsourcedJobState, RepairStatus } from '@prisma/client';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../../auth/permissions/catalog';
import { defaultKeys } from '../../../auth/permissions/permissions.fake';
import {
  SENDABLE_STATUSES,
  canHandleJobMoney,
  canSeeJobMoney,
  jobOrderNumber,
  sendDatesProblem,
  workRequestedDraft,
} from './outsource-rules';

// covers: spec 0038 AC-3, 0002 AC-15 (the pure rules of a shop job)

const keys = (...k: PermissionKey[]) => buildAbility('u1', new Set(k));
const role = (r: string) => buildAbility('u1', defaultKeys([r]));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('job order numbers and the work draft (0002 AC-15)', () => {
  it('numbers a job by the ticket and its round', () => {
    expect(jobOrderNumber('REP-20261203-K7Q2', 1)).toBe('REP-20261203-K7Q2-S1');
    expect(jobOrderNumber('REP-0142', 2)).toBe('REP-0142-S2');
  });

  it('drafts one line per issue, in order', () => {
    expect(
      workRequestedDraft([
        { description: ' [Brakes] Worn pads: grinding noise ' },
        { description: 'Leaking hub seal' },
      ]),
    ).toBe(
      'Issue 1: [Brakes] Worn pads: grinding noise\nIssue 2: Leaking hub seal',
    );
  });

  it('sends from Open, Assigned, In progress and On hold only (M9)', () => {
    expect([...SENDABLE_STATUSES]).toEqual([
      RepairStatus.OPEN,
      RepairStatus.ASSIGNED,
      RepairStatus.IN_PROGRESS,
      RepairStatus.ON_HOLD,
    ]);
  });
});

describe('send dates (0002 AC-15)', () => {
  const now = new Date('2026-12-03T02:00:00Z');
  const at = (ms: number) => new Date(now.getTime() + ms);

  it('takes now, up to 7 days back, and a return up to 90 days after', () => {
    expect(sendDatesProblem(now, at(2 * DAY), now)).toBeNull();
    expect(sendDatesProblem(at(-7 * DAY), at(83 * DAY), now)).toBeNull();
    expect(sendDatesProblem(at(60_000), at(DAY), now)).toBeNull();
  });

  it('refuses a future send, one too far back, and a return too early or too late', () => {
    expect(sendDatesProblem(at(HOUR), at(DAY), now)).toBe(
      "The send date can't be in the future.",
    );
    expect(sendDatesProblem(at(-8 * DAY), at(DAY), now)).toMatch(/7 days back/);
    expect(sendDatesProblem(now, now, now)).toBe(
      'The expected return must be after the send date.',
    );
    expect(sendDatesProblem(now, at(91 * DAY), now)).toMatch(/90 days/);
  });
});

describe('who sees a shop job’s money (0038 AC-3)', () => {
  const atShop = { state: OutsourcedJobState.AT_SHOP };
  const waiting = { state: OutsourcedJobState.AWAITING_APPROVAL };

  it('shows it to Admins and Chief Mechanics by default, never to Mechanics', () => {
    expect(canSeeJobMoney(role('ADMIN'), atShop)).toBe(true);
    expect(canSeeJobMoney(role('CHIEF_MECHANIC'), atShop)).toBe(true);
    expect(canSeeJobMoney(role('MECHANIC'), atShop)).toBe(false);
    expect(canHandleJobMoney(role('CHIEF_MECHANIC'))).toBe(true);
    expect(canHandleJobMoney(role('MECHANIC'))).toBe(false);
  });

  it('follows ticket.outsource.costs, not ticket.outsource', () => {
    const sender = keys('ticket.view_all', 'ticket.outsource');
    expect(canSeeJobMoney(sender, atShop)).toBe(false);
    expect(canHandleJobMoney(sender)).toBe(false);
    const handler = keys(
      'ticket.view_all',
      'ticket.outsource',
      'ticket.outsource.costs',
    );
    expect(canSeeJobMoney(handler, atShop)).toBe(true);
    expect(canHandleJobMoney(handler)).toBe(true);
  });

  it('shows approvers the money only while the job waits for them', () => {
    const approver = keys('ticket.view_all', 'ticket.outsource.approve');
    expect(canSeeJobMoney(approver, waiting)).toBe(true);
    expect(canSeeJobMoney(approver, atShop)).toBe(false);
    expect(canHandleJobMoney(approver)).toBe(false);
  });
});
