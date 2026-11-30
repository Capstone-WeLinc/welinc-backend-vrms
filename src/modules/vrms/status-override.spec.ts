import { RepairStatus } from '@prisma/client';
import { overrideView } from './repairs.service';
import { overrideMechanicProblem } from './status-override';

// Spec 0033: the mechanic rule and the read side's override values

describe('overrideMechanicProblem (AC-2, AC-11)', () => {
  it('refuses Open with a mechanic and Assigned with none, and allows the rest', () => {
    expect(
      overrideMechanicProblem(RepairStatus.OPEN, 1)?.getResponse(),
    ).toMatchObject({ code: 'HAS_MECHANICS' });
    expect(
      overrideMechanicProblem(RepairStatus.ASSIGNED, 0)?.getResponse(),
    ).toMatchObject({ code: 'NO_MECHANICS' });
    expect(overrideMechanicProblem(RepairStatus.OPEN, 0)).toBeNull();
    expect(overrideMechanicProblem(RepairStatus.ASSIGNED, 2)).toBeNull();
    expect(overrideMechanicProblem(RepairStatus.IN_PROGRESS, 0)).toBeNull();
    expect(overrideMechanicProblem(RepairStatus.CLOSED, 0)).toBeNull();
  });
});

describe('overrideView (AC-5, AC-9)', () => {
  const AT = new Date('2026-12-01T02:00:00.000Z');
  const row = (before: string, after: string, createdAt = AT) => ({
    changes: [{ field: 'repairStatus', before, after }],
    note: 'Closed by mistake',
    actorName: 'Ana Reyes',
    actorEmail: 'vrms.admin@welinc.com',
    createdAt,
  });

  it('shows the line while the override is the latest status move', () => {
    const view = overrideView(
      {
        repairStatus: RepairStatus.IN_PROGRESS,
        statusChangedAt: AT,
        verifiedByUserId: null,
      },
      row('CLOSED', 'IN_PROGRESS'),
    );
    expect(view.override).toEqual({
      byName: 'Ana Reyes',
      at: AT.toISOString(),
      reason: 'Closed by mistake',
      from: 'CLOSED',
    });
    expect(view.closedByOverride).toBe(false);
  });

  it('hides the line after any later move', () => {
    const later = new Date(AT.getTime() + 60_000);
    expect(
      overrideView(
        {
          repairStatus: RepairStatus.FOR_VERIFICATION,
          statusChangedAt: later,
          verifiedByUserId: null,
        },
        row('CLOSED', 'IN_PROGRESS'),
      ).override,
    ).toBeNull();
  });

  it('marks a verifierless close as by override only when the newest override closed it', () => {
    const closed = {
      repairStatus: RepairStatus.CLOSED,
      statusChangedAt: AT,
      verifiedByUserId: null,
    };
    expect(
      overrideView(closed, row('FOR_VERIFICATION', 'CLOSED')),
    ).toMatchObject({
      closedByOverride: true,
      closedByOverrideName: 'Ana Reyes',
    });
    // Closed without a verifier, never by override
    expect(overrideView(closed, null).closedByOverride).toBe(false);
    // A Chief verified it after an older override reopened it
    expect(
      overrideView(
        { ...closed, verifiedByUserId: 'chief-1' },
        row('CLOSED', 'IN_PROGRESS', new Date(0)),
      ).closedByOverride,
    ).toBe(false);
  });
});
