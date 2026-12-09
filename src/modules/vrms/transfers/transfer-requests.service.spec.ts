import type { HttpException } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../../auth/permissions/catalog';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { UserRole } from '../../../auth/built-in-roles.testing';
import type { PrismaService } from '../../../shared/prisma.service';
import { FakeNotifications } from '../../notifications/notifications.fake';
import type { RepairsService } from '../repairs.service';
import { TransferRequestsService } from './transfer-requests.service';
import { fakeTimeEntries } from '../time-log/time-entries.fake';

// covers: spec 0034 AC-1, AC-2, AC-3, AC-5, AC-6, AC-7, AC-9, AC-10, AC-11, AC-12 (the service's
// guards and writes, with Prisma faked)

const person = (sub: string, name: string, role: string) => ({
  sub,
  email: `${name.split(' ')[0].toLowerCase()}@welinc.com`,
  name,
  roles: [{ role, system: 'VRMS' }],
  system: 'VRMS',
});

const jun = person(
  '00000000-0000-4000-8000-000000000001',
  'Jun Reyes',
  UserRole.MECHANIC,
);
const ana = person(
  '00000000-0000-4000-8000-000000000004',
  'Ana Cruz',
  UserRole.MECHANIC,
);
const chief = person(
  '00000000-0000-4000-8000-000000000002',
  'Carlo Santos',
  UserRole.CHIEF_MECHANIC,
);
const ability = (u: typeof jun) => defaultAbility(u);

const refusal = (call: Promise<unknown>): Promise<HttpException> =>
  call.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: HttpException) => error,
  );
const codeOf = (e: HttpException) =>
  (e.getResponse() as { code?: string }).code;

type Opts = {
  status?: RepairStatus;
  waiting?: boolean;
  requestStatus?: string;
  lockedStatus?: string;
  onTicket?: string[];
  reasonKey?: string;
  candidate?: Record<string, unknown> | null;
  requestedBy?: string;
};

function setup(opts: Opts = {}) {
  const calls: string[] = [];
  const audit: { action: string; changes: unknown; note: unknown }[] = [];
  const onTicket = opts.onTicket ?? ['m1'];
  const ticket = {
    id: 't1',
    repairNumber: 'REP-20261201-0001',
    repairStatus: opts.status ?? RepairStatus.IN_PROGRESS,
    verifiedByUserId: null,
    assignments: onTicket.map((id) => ({
      mechanicId: id,
      mechanic: {
        id,
        name: id,
        authUserId: id === 'm1' ? jun.sub : `${id}-user`,
        isActive: true,
      },
    })),
    transferRequests: opts.waiting
      ? [{ id: 'r1', requestedByUserId: jun.sub }]
      : [],
  };
  const request = {
    status: opts.requestStatus ?? 'PENDING',
    repairTicketId: 't1',
    mechanicId: 'm1',
    requestedByUserId: opts.requestedBy ?? jun.sub,
    requestedByName: 'Jun Reyes',
  };
  const candidate =
    opts.candidate === undefined
      ? {
          id: 'm2',
          name: 'Ana Cruz',
          authUserId: ana.sub,
          isActive: true,
          assignable: true,
        }
      : opts.candidate;
  const tx = {
    timeEntry: fakeTimeEntries(),
    $executeRaw: jest.fn(() => {
      calls.push('ticket lock');
      return Promise.resolve(1);
    }),
    $queryRaw: jest.fn(() => {
      calls.push('request lock');
      return Promise.resolve([{ status: opts.lockedStatus ?? 'PENDING' }]);
    }),
    repairTicket: {
      update: jest.fn(() => {
        calls.push('ticket stamp');
        return Promise.resolve({});
      }),
    },
    ticketAssignment: {
      count: jest.fn(() => Promise.resolve(1)),
      findMany: jest.fn(() =>
        Promise.resolve(onTicket.map((mechanicId) => ({ mechanicId }))),
      ),
      deleteMany: jest.fn((args: unknown) => {
        calls.push(`unassign ${JSON.stringify(args)}`);
        return Promise.resolve({ count: 1 });
      }),
      create: jest.fn((args: { data: { mechanicId: string } }) => {
        calls.push(`assign ${args.data.mechanicId}`);
        return Promise.resolve({});
      }),
    },
    mechanic: { findUnique: jest.fn(() => Promise.resolve(candidate)) },
    transferRequest: {
      count: jest.fn(() => Promise.resolve(0)),
      create: jest.fn(() => {
        calls.push('request created');
        return Promise.resolve({});
      }),
      update: jest.fn((args: { data: { status: string } }) => {
        calls.push(`request ${args.data.status}`);
        return Promise.resolve({});
      }),
    },
    auditLog: {
      create: jest.fn(
        (args: {
          data: { action: string; changes: unknown; note: unknown };
        }) => {
          calls.push(args.data.action);
          audit.push(args.data);
          return Promise.resolve({});
        },
      ),
    },
  };
  const prisma = {
    repairTicket: {
      findUnique: jest.fn().mockResolvedValue(ticket),
      findUniqueOrThrow: jest.fn().mockResolvedValue(ticket),
    },
    transferRequest: { findUnique: jest.fn().mockResolvedValue(request) },
    lookupValue: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'rs1',
        name: opts.reasonKey === 'other' ? 'Other' : 'Too much work',
        nameKey: opts.reasonKey ?? 'too much work',
      }),
    },
    mechanic: { findUnique: jest.fn(() => Promise.resolve(candidate)) },
    $transaction: jest.fn((run: (t: typeof tx) => unknown) => run(tx)),
  };
  const repairs = { present: jest.fn(() => Promise.resolve({ id: 't1' })) };
  const notifications = new FakeNotifications();
  const service = new TransferRequestsService(
    prisma as unknown as PrismaService,
    repairs as unknown as RepairsService,
    notifications.asService(),
  );
  return { service, calls, audit, notifications, tx };
}

describe('TransferRequestsService.request (spec 0034)', () => {
  it('AC-1, AC-12 and AC-11: a mechanic on the ticket asks; one audit row; deciders are told', async () => {
    const { service, calls, audit, notifications } = setup();
    await service.request('t1', { reasonId: 'rs1' }, jun, ability(jun));
    expect(calls).toEqual([
      'ticket lock',
      'request created',
      'TRANSFER_REQUESTED',
    ]);
    expect(audit[0].changes).toEqual(
      expect.arrayContaining([
        { field: 'transferReason', before: null, after: 'Too much work' },
      ]),
    );
    expect(notifications.calls[0].events).toEqual([
      {
        type: 'transfer.requested',
        ticketId: 't1',
        data: { reason: 'Too much work' },
      },
    ]);
  });

  it('AC-1: someone not on the ticket gets 403', async () => {
    const { service } = setup({ onTicket: ['m9'] });
    const e = await refusal(
      service.request('t1', { reasonId: 'rs1' }, chief, ability(chief)),
    );
    expect(e.getStatus()).toBe(403);
  });

  it('AC-1: a ticket For verification answers 409 TRANSFER_NOT_ALLOWED', async () => {
    const { service } = setup({ status: RepairStatus.FOR_VERIFICATION });
    const e = await refusal(
      service.request('t1', { reasonId: 'rs1' }, jun, ability(jun)),
    );
    expect(codeOf(e)).toBe('TRANSFER_NOT_ALLOWED');
  });

  it('AC-3: a second request answers 409 TRANSFER_PENDING', async () => {
    const { service } = setup({ waiting: true });
    const e = await refusal(
      service.request('t1', { reasonId: 'rs1' }, jun, ability(jun)),
    );
    expect(codeOf(e)).toBe('TRANSFER_PENDING');
  });

  it('AC-2: Other with no note answers 400', async () => {
    const { service } = setup({ reasonKey: 'other' });
    const e = await refusal(
      service.request('t1', { reasonId: 'rs1', note: '  ' }, jun, ability(jun)),
    );
    expect(e.getStatus()).toBe(400);
  });

  it('AC-2: suggesting the requester answers 400', async () => {
    const { service } = setup({
      candidate: {
        id: 'm1',
        name: 'Jun',
        authUserId: jun.sub,
        isActive: true,
        assignable: true,
      },
    });
    const e = await refusal(
      service.request(
        't1',
        { reasonId: 'rs1', suggestedMechanicId: 'm1' },
        jun,
        ability(jun),
      ),
    );
    expect(e.getStatus()).toBe(400);
  });
});

describe('TransferRequestsService decisions (spec 0034)', () => {
  it('AC-5, AC-12 and AC-11: approving swaps the requester for the replacement, one row, two items', async () => {
    const { service, calls, audit, notifications } = setup();
    await service.approve(
      'r1',
      { replacementMechanicId: 'm2' },
      chief,
      ability(chief),
    );
    expect(calls).toEqual([
      'ticket stamp',
      'request lock',
      'unassign {"where":{"repairTicketId":"t1","mechanicId":"m1"}}',
      'assign m2',
      'request APPROVED',
      'TRANSFER_APPROVED',
    ]);
    expect(audit[0].changes).toEqual([
      { field: 'mechanic', before: 'Jun Reyes', after: 'Ana Cruz' },
    ]);
    expect(notifications.calls[0].events.map((e) => e.type)).toEqual([
      'transfer.approved',
      'ticket.assigned',
    ]);
    expect(notifications.calls[0].events[0].mechanicIds).toEqual(['m1']);
    expect(notifications.calls[0].events[1].mechanicIds).toEqual(['m2']);
  });

  it('AC-5: no replacement while the requester is alone answers 400 and writes nothing', async () => {
    const { service, calls } = setup();
    const e = await refusal(service.approve('r1', {}, chief, ability(chief)));
    expect(e.getStatus()).toBe(400);
    expect(calls).not.toContain('request APPROVED');
  });

  it("spec 0039 AC-8: approving ends the requester's running clock on the ticket", async () => {
    const { service, tx } = setup();
    await tx.timeEntry.create({
      data: {
        repairTicketId: 't1',
        mechanicId: 'm1',
        startedAt: new Date(Date.now() - 3_600_000),
      },
    });
    await service.approve(
      'r1',
      { replacementMechanicId: 'm2' },
      chief,
      ability(chief),
    );
    expect(tx.timeEntry.rows[0]).toMatchObject({ endReason: 'UNASSIGNED' });
    expect(tx.timeEntry.rows[0].endedAt).not.toBeNull();
  });

  it('AC-5: with another mechanic staying, approving needs no replacement', async () => {
    const { service, calls } = setup({ onTicket: ['m1', 'm3'] });
    await service.approve('r1', {}, chief, ability(chief));
    expect(calls).toContain('request APPROVED');
    expect(calls.some((c) => c.startsWith('assign'))).toBe(false);
  });

  it('AC-10: the requester can not decide their own request', async () => {
    const chiefAsked = setup({ requestedBy: chief.sub });
    const e = await refusal(
      chiefAsked.service.approve(
        'r1',
        { replacementMechanicId: 'm2' },
        chief,
        ability(chief),
      ),
    );
    expect(codeOf(e)).toBe('OWN_TRANSFER');
  });

  it('AC-9: a request decided before the lock answers 409 TRANSFER_DECIDED', async () => {
    const { service, calls } = setup({ lockedStatus: 'APPROVED' });
    const e = await refusal(
      service.reject(
        'r1',
        { reason: 'We need you on this one' },
        chief,
        ability(chief),
      ),
    );
    expect(codeOf(e)).toBe('TRANSFER_DECIDED');
    expect(calls).not.toContain('request REJECTED');
  });

  it('AC-9: a request no longer waiting answers 409 before any write', async () => {
    const { service, calls } = setup({ requestStatus: 'CANCELLED' });
    const e = await refusal(service.withdraw('r1', jun, ability(jun)));
    expect(codeOf(e)).toBe('TRANSFER_DECIDED');
    expect(calls).toEqual([]);
  });

  it('AC-6 and AC-11: rejecting keeps the mechanics and tells the requester why', async () => {
    const { service, calls, audit, notifications } = setup();
    await service.reject(
      'r1',
      { reason: 'We need you on this one' },
      chief,
      ability(chief),
    );
    expect(calls).toEqual([
      'ticket lock',
      'request lock',
      'request REJECTED',
      'TRANSFER_DECLINED',
    ]);
    expect(audit[0].note).toBe('We need you on this one');
    expect(notifications.calls[0].events).toEqual([
      {
        type: 'transfer.rejected',
        ticketId: 't1',
        mechanicIds: ['m1'],
        data: { reason: 'We need you on this one' },
      },
    ]);
  });

  it('AC-7: the requester withdraws; nobody is told', async () => {
    const { service, calls, audit, notifications } = setup();
    await service.withdraw('r1', jun, ability(jun));
    expect(calls).toEqual([
      'ticket lock',
      'request lock',
      'request CANCELLED',
      'TRANSFER_CANCELLED',
    ]);
    expect(audit[0].changes).toEqual(
      expect.arrayContaining([
        { field: 'cancelCause', before: null, after: 'WITHDRAWN' },
      ]),
    );
    expect(notifications.calls).toEqual([]);
  });

  it('AC-7: someone else on the ticket can not withdraw it', async () => {
    const { service } = setup();
    const e = await refusal(service.withdraw('r1', ana, ability(ana)));
    expect(e.getStatus()).toBe(403);
  });
});

// Spec 0046, Coverage and AC-12: the dashboard list holds the requests the caller may decide
describe('TransferRequestsService.listWaiting (spec 0046)', () => {
  function listed() {
    const findMany = jest.fn(() => Promise.resolve([]));
    const prisma = {
      transferRequest: { findMany, count: jest.fn(() => Promise.resolve(0)) },
    };
    const service = new TransferRequestsService(
      prisma as unknown as PrismaService,
      {} as RepairsService,
      new FakeNotifications().asService(),
    );
    const ticketWhere = () =>
      (
        findMany.mock.calls[0] as unknown as [
          { where: { repairTicket: { AND: unknown[] } } },
        ]
      )[0].where.repairTicket.AND;
    return { service, ticketWhere };
  }
  const limited = buildAbility(
    'u1',
    new Set<PermissionKey>(['ticket.view', 'ticket.view_all', 'ticket.assign']),
    ['g1'],
  );

  it('leaves out tickets the caller is only borrowed for', async () => {
    const { service, ticketWhere } = listed();
    await service.listWaiting(limited);
    // The assign scope is the garage alone, without the "assigned to me" half of read
    expect(ticketWhere()).toContainEqual({
      OR: [{ garageId: { in: ['g1'] } }],
    });
  });

  it('narrows to the picked garage, and gives none for one the caller lacks', async () => {
    const { service, ticketWhere } = listed();
    await service.listWaiting(limited, 'g2');
    expect(ticketWhere()).toContainEqual({ garageId: { in: [] } });
  });
});
