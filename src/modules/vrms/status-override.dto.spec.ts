import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RepairStatus } from '@prisma/client';
import { StatusOverrideDto } from './dto/status-override.dto';

// Spec 0033, AC-2 and AC-11: what the route's body may hold before the service sees it

const check = (body: Record<string, unknown>) =>
  validate(
    plainToInstance(StatusOverrideDto, {
      status: RepairStatus.IN_PROGRESS,
      reason: 'Closed by mistake',
      expectedStatus: RepairStatus.CLOSED,
      ...body,
    }),
  );

describe('StatusOverrideDto', () => {
  it('accepts a core status, a reason and the status the dialog opened on (AC-2)', async () => {
    expect(await check({})).toHaveLength(0);
  });

  it.each([
    RepairStatus.OPEN,
    RepairStatus.ASSIGNED,
    RepairStatus.IN_PROGRESS,
    RepairStatus.FOR_VERIFICATION,
    RepairStatus.CLOSED,
    RepairStatus.CANCELLED,
  ])('accepts %s as the target (AC-2)', async (status) => {
    expect(await check({ status })).toHaveLength(0);
  });

  it.each([
    RepairStatus.ON_HOLD,
    RepairStatus.OUTSOURCED,
    RepairStatus.PENDING_APPROVAL,
    'NOT_A_STATUS',
  ])('refuses %s as the target (AC-2)', async (status) => {
    const errors = await check({ status });
    expect(errors.map((e) => e.property)).toEqual(['status']);
  });

  it('counts the reason after trimming: 4 refused, 5 and 500 accepted, 501 refused (AC-2)', async () => {
    expect((await check({ reason: ' abcd ' }))[0]?.property).toBe('reason');
    expect(await check({ reason: '  abcde  ' })).toHaveLength(0);
    expect(await check({ reason: 'a'.repeat(500) })).toHaveLength(0);
    expect((await check({ reason: 'a'.repeat(501) }))[0]?.property).toBe(
      'reason',
    );
  });

  it('requires a reason and an expected status (AC-2, AC-11)', async () => {
    const errors = await validate(
      plainToInstance(StatusOverrideDto, { status: RepairStatus.OPEN }),
    );
    expect(errors.map((e) => e.property).sort()).toEqual([
      'expectedStatus',
      'reason',
    ]);
  });
});
