import { UserRole } from '../../auth/built-in-roles.testing';
import { defaultAbility } from '../../auth/permissions/permissions.fake';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { FakeSettings } from '../../settings/settings.fake';
import { FakeEmbeddings } from '../ai/embedding.fake';
import { FakeFleet } from '../integrations/fleet/vmms-fleet.fake';
import { fakeNotifications } from '../notifications/notifications.fake';
import { RepairsService } from './repairs.service';

// covers: spec 0029 AC-28 (child 0005): who may close a ticket as beyond repair, and when

const person = (role: string) => ({
  sub: '00000000-0000-4000-8000-000000000002',
  email: 'someone@welinc.com',
  name: 'Someone',
  roles: [{ role, system: 'VRMS' }],
  system: 'VRMS',
});
const admin = defaultAbility(person(UserRole.ADMIN));
const chief = defaultAbility(person(UserRole.CHIEF_MECHANIC));
const mechanic = defaultAbility(person(UserRole.MECHANIC));
const ticket = { id: 't1', vehicleId: 'v1' };

function setup(opts: { vmmsVehicleId?: string | null; asked?: boolean } = {}) {
  const prisma = {
    vehicle: {
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        vmmsVehicleId:
          opts.vmmsVehicleId === undefined ? 'vm-1' : opts.vmmsVehicleId,
      }),
    },
    retirementRequest: {
      findUnique: jest
        .fn()
        .mockResolvedValue(opts.asked ? { status: 'DECLINED' } : null),
    },
  };
  const service = new RepairsService(
    prisma as unknown as PrismaService,
    new FakeSettings({}),
    new FakeEmbeddings().asService(),
    new FakeFleet().asClient(),
    fakeNotifications(),
  );
  const check = (
    reason: string | undefined,
    ability: AppAbility,
    cost?: number,
  ) =>
    (
      service as unknown as {
        beyondRepairCheck: (
          t: typeof ticket,
          r: string | undefined,
          a: AppAbility,
          c?: number,
        ) => Promise<{ reason: string; estimatedRepairCost: number | null }>;
      }
    ).beyondRepairCheck(ticket, reason, ability, cost);
  return { check };
}

describe('RepairsService beyond repair close', () => {
  it('takes ticket.verify (Chief Mechanic or Admin), and answers the trimmed reason', async () => {
    const { check } = setup();
    await expect(check('  Chassis cracked  ', admin)).resolves.toEqual({
      reason: 'Chassis cracked',
      estimatedRepairCost: null,
    });
    await expect(check('Chassis cracked', chief)).resolves.toEqual({
      reason: 'Chassis cracked',
      estimatedRepairCost: null,
    });
    await expect(check('Chassis cracked', mechanic)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('carries the optional estimated repair cost', async () => {
    await expect(
      setup().check('Chassis cracked', admin, 420000),
    ).resolves.toEqual({
      reason: 'Chassis cracked',
      estimatedRepairCost: 420000,
    });
  });

  it('needs a reason of 5 to 500 characters', async () => {
    const { check } = setup();
    await expect(check('  ab ', admin)).rejects.toMatchObject({ status: 400 });
    await expect(check('x'.repeat(501), admin)).rejects.toMatchObject({
      status: 400,
    });
  });

  it('refuses a truck VMMS does not know (422) and a second ask on the ticket (409)', async () => {
    await expect(
      setup({ vmmsVehicleId: null }).check('Chassis cracked', admin),
    ).rejects.toMatchObject({ response: { code: 'TRUCK_NOT_IN_VMMS' } });
    await expect(
      setup({ asked: true }).check('Chassis cracked', admin),
    ).rejects.toMatchObject({ response: { code: 'RETIREMENT_ALREADY_ASKED' } });
  });
});
