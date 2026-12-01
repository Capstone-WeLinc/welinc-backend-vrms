import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { UserRole } from '../../auth/built-in-roles.testing';
import { PrismaService } from '../../shared/prisma.service';
import { defaultAbility } from '../../auth/permissions/permissions.fake';
import { FakeSettings } from '../../settings/settings.fake';
import { FakeEmbeddings } from '../ai/embedding.fake';
import { FakeFleet } from '../integrations/fleet/vmms-fleet.fake';
import { fakeNotifications } from '../notifications/notifications.fake';
import { applyStatusMove } from './apply-status-move';
import { reopenGuard } from './status-override';
import { RepairsService } from './repairs.service';

jest.mock('./apply-status-move', () => ({
  ...jest.requireActual<object>('./apply-status-move'),
  applyStatusMove: jest.fn(() => Promise.resolve()),
}));
jest.mock('./status-override', () => ({
  ...jest.requireActual<object>('./status-override'),
  reopenGuard: jest.fn(() => Promise.resolve()),
}));

// Spec 0033: the route's order of work, with the move and the guard stubbed (they have their
// own specs). What matters here is what runs, in what order, and what a refusal leaves alone.

const admin = {
  sub: '00000000-0000-4000-8000-000000000002',
  email: 'vrms.admin@welinc.com',
  name: 'Victor Ramos',
  roles: [{ role: UserRole.ADMIN, system: 'VRMS' }],
  system: 'VRMS',
};
const chief = {
  sub: '00000000-0000-4000-8000-000000000020',
  email: 'vrms.chief@welinc.com',
  name: 'Ramon Villanueva',
  roles: [{ role: UserRole.CHIEF_MECHANIC, system: 'VRMS' }],
  system: 'VRMS',
};

const TICKET = '00000000-0000-4000-8000-0000000000aa';

function setup(status: RepairStatus) {
  const ticket = {
    id: TICKET,
    repairNumber: 'REP-1',
    repairStatus: status,
    vehicleId: 'v1',
    assignments: [],
  };
  const tx = {
    // Spec 0029 (child 0005): no retirement waits
    retirementRequest: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    repairTicket: {
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: TICKET }),
    },
  };
  const prisma = {
    // Spec 0029 (child 0005): no retirement waits
    retirementRequest: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    repairTicket: { findUnique: jest.fn().mockResolvedValue(ticket) },
    $transaction: jest.fn((run: (client: typeof tx) => unknown) => run(tx)),
  };
  const service = new RepairsService(
    prisma as unknown as PrismaService,
    new FakeSettings({}),
    new FakeEmbeddings().asService(),
    new FakeFleet().asClient(),
    fakeNotifications(),
  );
  // present() builds the whole reply; only the order of work matters here
  jest
    .spyOn(service as unknown as { present: () => unknown }, 'present')
    .mockReturnValue({ ok: true });
  return { prisma, tx, service, ticket };
}

const body = (over: Record<string, unknown> = {}) => ({
  status: RepairStatus.IN_PROGRESS,
  reason: '  Closed by mistake  ',
  expectedStatus: RepairStatus.CLOSED,
  ...over,
});

beforeEach(() => jest.clearAllMocks());

describe('RepairsService.overrideStatus', () => {
  it('guards the reopen, then moves with the trimmed reason as an override (AC-3, AC-12)', async () => {
    const { prisma, tx, service, ticket } = setup(RepairStatus.CLOSED);
    await service.overrideStatus(TICKET, body(), admin, defaultAbility(admin));

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(reopenGuard).toHaveBeenCalledWith(
      tx,
      ticket,
      RepairStatus.IN_PROGRESS,
    );
    expect(applyStatusMove).toHaveBeenCalledWith(
      tx,
      ticket,
      expect.objectContaining({
        from: [RepairStatus.CLOSED],
        to: RepairStatus.IN_PROGRESS,
      }),
      admin,
      'Closed by mistake',
      expect.any(Date),
      {
        override: { reason: 'Closed by mistake' },
        repeatRule: { count: 3, windowDays: 90 },
      },
    );
    expect((reopenGuard as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (applyStatusMove as jest.Mock).mock.invocationCallOrder[0],
    );
  });

  it('answers 409 STATUS_CHANGED for a stale dialog and opens no transaction (AC-11)', async () => {
    const { prisma, service } = setup(RepairStatus.IN_PROGRESS);
    await expect(
      service.overrideStatus(
        TICKET,
        body() as never,
        admin,
        defaultAbility(admin),
      ),
    ).rejects.toMatchObject({ response: { code: 'STATUS_CHANGED' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(applyStatusMove).not.toHaveBeenCalled();
  });

  it('answers 409 SAME_STATUS when the target is the current status (AC-11)', async () => {
    const { prisma, service } = setup(RepairStatus.CLOSED);
    await expect(
      service.overrideStatus(
        TICKET,
        body({ status: RepairStatus.CLOSED }) as never,
        admin,
        defaultAbility(admin),
      ),
    ).rejects.toMatchObject({ response: { code: 'SAME_STATUS' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('writes nothing when the guard refuses (AC-12)', async () => {
    const { service } = setup(RepairStatus.CLOSED);
    (reopenGuard as jest.Mock).mockRejectedValueOnce(new Error('guard'));
    await expect(
      service.overrideStatus(
        TICKET,
        body() as never,
        admin,
        defaultAbility(admin),
      ),
    ).rejects.toThrow('guard');
    expect(applyStatusMove).not.toHaveBeenCalled();
  });

  it('answers 404 for a missing ticket', async () => {
    const { prisma, service } = setup(RepairStatus.CLOSED);
    prisma.repairTicket.findUnique.mockResolvedValue(null);
    await expect(
      service.overrideStatus(
        TICKET,
        body() as never,
        admin,
        defaultAbility(admin),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses a caller who cannot read the ticket (AC-1)', async () => {
    const { service } = setup(RepairStatus.CLOSED);
    const nobody = { ...chief, sub: 'someone-else' };
    const ability = defaultAbility(nobody);
    jest.spyOn(ability, 'can').mockReturnValue(false);
    await expect(
      service.overrideStatus(TICKET, body() as never, nobody, ability),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(applyStatusMove).not.toHaveBeenCalled();
  });
});
