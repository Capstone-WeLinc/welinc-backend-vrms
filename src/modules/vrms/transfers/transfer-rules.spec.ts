import { RepairStatus } from '@prisma/client';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { UserRole } from '../../../auth/built-in-roles.testing';
import {
  candidateProblem,
  cleanNote,
  isTransferable,
  needsReplacement,
  noteProblem,
} from './transfer-rules';
import { canRequestTransfer, transferView } from './transfer-views';

// covers: spec 0034 AC-1, AC-2, AC-5, AC-7, AC-10 (the pure rules and the CASL rules)

const caller = (sub: string, role: string) =>
  defaultAbility({ sub, roles: [{ role, system: 'VRMS' }] });

const MECH = '00000000-0000-4000-8000-000000000001';
const CHIEF = '00000000-0000-4000-8000-000000000002';
const ADMIN = '00000000-0000-4000-8000-000000000003';

function ticket(
  status: RepairStatus,
  waiting: { requestedByUserId: string } | null = null,
) {
  return {
    id: 't1',
    repairStatus: status,
    assignments: [{ mechanic: { authUserId: MECH } }],
    transferRequests: waiting
      ? [
          {
            id: 'r1',
            status: 'PENDING' as const,
            mechanicId: 'm1',
            requestedByUserId: waiting.requestedByUserId,
            requestedByName: 'Jun Reyes',
            note: null,
            createdAt: new Date('2026-12-01T01:00:00Z'),
            reason: { id: 'rs1', name: 'Too much work' },
            suggestedMechanic: null,
          },
        ]
      : [],
  } as unknown as Parameters<typeof canRequestTransfer>[0];
}

describe('transfer rules (spec 0034)', () => {
  it('AC-1: only Assigned, In progress and On hold (spec 0049, AC-4a) are transferable', () => {
    expect(isTransferable(RepairStatus.ASSIGNED)).toBe(true);
    expect(isTransferable(RepairStatus.IN_PROGRESS)).toBe(true);
    expect(isTransferable(RepairStatus.ON_HOLD)).toBe(true);
    for (const s of [
      RepairStatus.OPEN,
      RepairStatus.FOR_VERIFICATION,
      RepairStatus.OUTSOURCED,
      RepairStatus.PENDING_APPROVAL,
      RepairStatus.CLOSED,
      RepairStatus.CANCELLED,
    ]) {
      expect(isTransferable(s)).toBe(false);
    }
  });

  it('AC-2: the note is required with Other, optional otherwise, at most 500', () => {
    expect(cleanNote('   ')).toBeNull();
    expect(cleanNote('  left early ')).toBe('left early');
    expect(noteProblem('other', null)).toMatch(/Other/);
    expect(noteProblem('other', 'family emergency')).toBeNull();
    expect(noteProblem('too much work', null)).toBeNull();
    expect(noteProblem('too much work', 'x'.repeat(501))).toMatch(/500/);
  });

  describe('AC-2 and AC-5: who may be suggested or take over', () => {
    const good = {
      id: 'm2',
      authUserId: 'u2',
      isActive: true,
      assignable: true,
    };
    it('accepts an active, assignable mechanic not on the ticket', () => {
      expect(candidateProblem(good, 'm1', ['m1'], null)).toBeNull();
    });
    it('refuses a missing, inactive or unassignable one', () => {
      expect(candidateProblem(null, 'm1', ['m1'], null)).not.toBeNull();
      expect(
        candidateProblem({ ...good, isActive: false }, 'm1', ['m1'], null),
      ).not.toBeNull();
      expect(
        candidateProblem({ ...good, assignable: false }, 'm1', ['m1'], null),
      ).not.toBeNull();
    });
    it('refuses the requester, someone already on it, and the verifier', () => {
      expect(
        candidateProblem({ ...good, id: 'm1' }, 'm1', ['m1'], null),
      ).toMatch(/other than/);
      expect(candidateProblem(good, 'm1', ['m1', 'm2'], null)).toMatch(
        /already/,
      );
      expect(candidateProblem(good, 'm1', ['m1'], 'u2')).toMatch(/verified/);
    });
  });

  it('AC-5: a replacement is needed only when the requester is alone on the ticket', () => {
    expect(needsReplacement('m1', ['m1'])).toBe(true);
    expect(needsReplacement('m1', ['m1', 'm2'])).toBe(false);
  });
});

describe('transfer abilities (spec 0034)', () => {
  it('AC-1: a mechanic on a transferable ticket with none waiting may ask', () => {
    const mech = caller(MECH, UserRole.MECHANIC);
    expect(canRequestTransfer(ticket(RepairStatus.IN_PROGRESS), mech)).toBe(
      true,
    );
    expect(canRequestTransfer(ticket(RepairStatus.ASSIGNED), mech)).toBe(true);
    expect(
      canRequestTransfer(ticket(RepairStatus.FOR_VERIFICATION), mech),
    ).toBe(false);
    expect(
      canRequestTransfer(
        ticket(RepairStatus.IN_PROGRESS, { requestedByUserId: MECH }),
        mech,
      ),
    ).toBe(false);
  });

  it('AC-1: someone not on the ticket may not ask, even with ticket.work', () => {
    const other = caller(CHIEF, UserRole.CHIEF_MECHANIC);
    expect(canRequestTransfer(ticket(RepairStatus.IN_PROGRESS), other)).toBe(
      false,
    );
    const admin = caller(ADMIN, UserRole.ADMIN);
    expect(canRequestTransfer(ticket(RepairStatus.IN_PROGRESS), admin)).toBe(
      false,
    );
  });

  it('AC-5, AC-7 and AC-10: the requester withdraws, a Chief or Admin decides, nobody decides their own', () => {
    const t = ticket(RepairStatus.IN_PROGRESS, { requestedByUserId: MECH });
    const asMech = transferView(t, caller(MECH, UserRole.MECHANIC))!;
    expect(asMech.canWithdraw).toBe(true);
    expect(asMech.canDecide).toBe(false);

    const asChief = transferView(t, caller(CHIEF, UserRole.CHIEF_MECHANIC))!;
    expect(asChief.canDecide).toBe(true);
    expect(asChief.canWithdraw).toBe(false);

    const asAdmin = transferView(t, caller(ADMIN, UserRole.ADMIN))!;
    expect(asAdmin.canDecide).toBe(true);
    expect(asAdmin.canWithdraw).toBe(false);

    // A Chief who asked can't decide their own request
    const chiefAsked = ticket(RepairStatus.IN_PROGRESS, {
      requestedByUserId: CHIEF,
    });
    const own = transferView(
      chiefAsked,
      caller(CHIEF, UserRole.CHIEF_MECHANIC),
    )!;
    expect(own.canDecide).toBe(false);
    expect(own.canWithdraw).toBe(true);
  });

  it('shows nothing when no request waits', () => {
    expect(
      transferView(
        ticket(RepairStatus.IN_PROGRESS),
        caller(CHIEF, UserRole.CHIEF_MECHANIC),
      ),
    ).toBeNull();
  });
});
