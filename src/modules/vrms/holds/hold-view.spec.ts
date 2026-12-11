import { HoldDecision, RepairStatus } from '@prisma/client';
import type { RepairTicket } from '@prisma/client';
import { UserRole } from '../../../auth/built-in-roles.testing';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import {
  costsEditable,
  detailHoldView,
  listHoldView,
  openHoldOf,
  partsToAddWhere,
  sortOnHold,
} from './hold-view';

// covers: spec 0049 AC-18 (what is offered), AC-20 (the list row and the On hold order)

const NOW = new Date('2026-12-10T02:00:00.000Z');
const at = (h: number) => new Date(NOW.getTime() + h * 3_600_000);

function held(id: string, startedAt: Date, expectedAt: Date) {
  return {
    id,
    repairStatus: RepairStatus.ON_HOLD,
    statusChangedAt: startedAt,
    holds: [
      {
        id: `h-${id}`,
        reasonName: 'Waiting for parts',
        note: null,
        expectedAt,
        decision: HoldDecision.PENDING,
        requestedByUserId: 'u1',
        requestedByName: 'Jun',
        startedAt,
        reason: { code: 'parts' },
        parts: [],
      },
    ],
  };
}

describe('hold views (spec 0049)', () => {
  it('sorts On hold late first, then the oldest hold, then the id (AC-20)', () => {
    const fresh = held('a', at(-1), at(24));
    const old = held('b', at(-48), at(24));
    const lateNew = held('c', at(-5), at(-1));
    const lateOld = held('d', at(-50), at(-2));
    const twin = held('e', at(-48), at(24));
    expect(
      sortOnHold([fresh, old, lateNew, twin, lateOld], NOW).map((t) => t.id),
    ).toEqual(['d', 'c', 'b', 'e', 'a']);
  });

  it('gives list rows the short form, late from the hold date only (AC-20)', () => {
    expect(listHoldView(held('a', at(-3), at(-1)), NOW)).toEqual({
      reasonName: 'Waiting for parts',
      startedAt: at(-3).toISOString(),
      expectedAt: at(-1).toISOString(),
      decision: 'PENDING',
      late: true,
    });
    expect(listHoldView(held('a', at(-3), at(1)), NOW)?.late).toBe(false);
    // Not On hold: no hold, even if a row came back
    const moved = {
      ...held('a', at(-3), at(1)),
      repairStatus: RepairStatus.IN_PROGRESS,
    };
    expect(listHoldView(moved, NOW)).toBeNull();
    expect(openHoldOf({ repairStatus: RepairStatus.ON_HOLD })).toBeNull();
  });

  it('offers parts only while the costs save would take them (AC-18)', () => {
    const t = (
      repairStatus: RepairStatus,
      isUnlocked = false,
      isLumpSum = false,
    ) => costsEditable({ repairStatus, isUnlocked, isLumpSum });
    expect(t(RepairStatus.FOR_VERIFICATION)).toBe(true);
    expect(t(RepairStatus.OUTSOURCED)).toBe(true);
    expect(t(RepairStatus.IN_PROGRESS)).toBe(true);
    expect(t(RepairStatus.PENDING_APPROVAL)).toBe(true);
    expect(t(RepairStatus.OPEN)).toBe(false);
    expect(t(RepairStatus.ASSIGNED)).toBe(false);
    expect(t(RepairStatus.ON_HOLD)).toBe(false);
    expect(t(RepairStatus.CLOSED)).toBe(false);
    expect(t(RepairStatus.CANCELLED)).toBe(false);
    expect(t(RepairStatus.CLOSED, true)).toBe(true);
    expect(t(RepairStatus.FOR_VERIFICATION, false, true)).toBe(false);
  });

  it('never offers lines of a rejected or cancelled hold (AC-18)', () => {
    expect(partsToAddWhere('t1')).toEqual({
      addedAt: null,
      dismissedAt: null,
      hold: {
        repairTicketId: 't1',
        endCause: { in: ['RESUMED', 'OUTSOURCED', 'OVERRIDE'] },
        decision: { not: 'REJECTED' },
      },
    });
  });

  it('tells the caller what they may do on the open hold (the API section, AC-9, AC-10)', () => {
    const user = (sub: string, role: string) => ({
      sub,
      email: `${sub}@welinc.com`,
      name: sub,
      roles: [{ role, system: 'VRMS' }],
      system: 'VRMS',
    });
    const jun = user('00000000-0000-4000-8000-000000000001', UserRole.MECHANIC);
    const ana = user('00000000-0000-4000-8000-000000000004', UserRole.MECHANIC);
    const chief = user(
      '00000000-0000-4000-8000-000000000002',
      UserRole.CHIEF_MECHANIC,
    );
    const base = held('t1', at(-3), at(5));
    const ticket = {
      ...base,
      holds: [{ ...base.holds[0], requestedByUserId: jun.sub }],
      garageId: 'g1',
      assignments: [{ mechanic: { authUserId: jun.sub } }],
    } as unknown as RepairTicket & {
      holds: typeof base.holds;
      assignments: { mechanic: { authUserId: string | null } }[];
    };
    const view = (u: typeof jun) =>
      detailHoldView(ticket, u.sub, defaultAbility(u), NOW)!;

    expect(view(chief)).toMatchObject({
      reasonCode: 'parts',
      late: false,
      canConfirm: true,
      canResume: true,
      canChangeDate: true,
    });
    // The requester resumes but never confirms their own hold
    expect(view(jun)).toMatchObject({
      canConfirm: false,
      canResume: true,
      canChangeDate: true,
    });
    // A mechanic not on the ticket does nothing
    expect(view(ana)).toMatchObject({
      canConfirm: false,
      canResume: false,
      canChangeDate: false,
    });
  });
});
