import type { PrismaClient } from '@prisma/client';
import { seedNotifications } from '../../prisma/seeds/notifications.seed';

// Every seeded bell item names the actor the way the API does: by role, or by system.

const NOW = Date.parse('2026-12-04T00:00:00.000Z');
const AT = new Date(NOW - 86_400_000);
const NAMES = ['Ana Cruz', 'Ben Reyes', 'Carla Santos'];

type Row = { type: string; actorName: string; message: string };

async function seeded(): Promise<Row[]> {
  const rows: Row[] = [];
  const none = { findMany: jest.fn().mockResolvedValue([]) };
  const found = (list: unknown[]) => ({
    findMany: jest.fn().mockResolvedValue(list),
  });
  const audit = (actorUserId: string | null, actorName: string) => ({
    repairTicketId: 't1',
    actorUserId,
    actorName,
    action: 'STATUS_CHANGE',
    changes: [
      {
        field: 'repairStatus',
        before: 'IN_PROGRESS',
        after: 'FOR_VERIFICATION',
      },
    ],
    note: null,
    createdAt: AT,
  });
  const prisma = {
    repairTicket: found([
      {
        id: 't1',
        repairNumber: 'REP-20261203-0001',
        repairStatus: 'FOR_VERIFICATION',
        createdAt: AT,
        dueAt: null,
        priority: 'HIGH',
        vehicle: { plateNumber: 'ABC 123' },
        issues: [],
        assignments: [{ mechanic: { authUserId: 'mech' } }],
      },
    ]),
    rolePermission: found([
      { role: 'CHIEF_MECHANIC', permission: 'ticket.verify' },
      { role: 'CHIEF_MECHANIC', permission: 'ticket.assign' },
    ]),
    vrmsPerson: found([
      { authUserId: 'chief', roles: ['CHIEF_MECHANIC'] },
      { authUserId: 'left', roles: [] },
    ]),
    mechanic: found([{ authUserId: 'left', role: 'MECHANIC' }]),
    // Spec 0046: no garages given
    personGarage: none,
    appSetting: { findUnique: jest.fn().mockResolvedValue(null) },
    ticketAssignment: found([
      {
        repairTicketId: 't1',
        assignedAt: AT,
        assignedByUserId: 'chief',
        assignedByName: NAMES[0],
        mechanic: { authUserId: 'mech' },
      },
    ]),
    auditLog: found([
      audit('left', NAMES[1]),
      audit('stranger', NAMES[2]),
      audit(null, 'VMMS'),
    ]),
    outsourcedJob: none,
    transferRequest: found([
      {
        repairTicketId: 't1',
        createdAt: AT,
        decidedAt: AT,
        status: 'REJECTED',
        requestedByUserId: 'left',
        requestedByName: NAMES[1],
        decidedByUserId: 'chief',
        decidedByName: NAMES[0],
        decisionReason: 'Stay on it',
        reason: { name: 'Overloaded' },
        replacementMechanic: null,
      },
    ]),
    referral: none,
    expediteRequest: none,
    notification: {
      deleteMany: jest.fn(),
      createMany: jest.fn(({ data }: { data: Row[] }) => rows.push(...data)),
    },
    notificationPreference: { deleteMany: jest.fn() },
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
  jest.spyOn(console, 'log').mockImplementation(() => {});
  await seedNotifications(prisma as unknown as PrismaClient, NOW);
  return rows;
}

describe('seeded notifications', () => {
  it('never names a person as the actor', async () => {
    const rows = await seeded();

    expect(new Set(rows.map((r) => r.type))).toEqual(
      new Set([
        'ticket.assigned',
        'ticket.verify_requested',
        'transfer.requested',
        'transfer.rejected',
      ]),
    );
    expect(new Set(rows.map((r) => r.actorName))).toEqual(
      new Set(['Chief Mechanic', 'Mechanic', 'A VRMS user', 'VMMS']),
    );
    for (const row of rows) {
      for (const name of NAMES) expect(row.message).not.toContain(name);
    }
  });
});
