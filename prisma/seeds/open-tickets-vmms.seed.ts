import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { vmmsRepairStatus } from '../../src/modules/integrations/vmms-repair-events';

// VMMS sets a truck Under Repair when VRMS tells it a ticket opened. The seed writes tickets
// straight into the database, so VMMS never hears of the open ones and shows their trucks as
// Available. This queues the same messages a real ticket would (OPENED, then its status) as
// pending, and VRMS's delivery worker sends them like any other. Tickets that already have a
// repair message count as unknown too: the referral ones were written as sent, but VMMS's seed has
// none of their work orders, so those messages are replaced by plain pending ones. VMMS takes one
// open VRMS repair per truck (a second OPENED is refused with 409), so only the oldest open
// ticket of each truck is queued. The messages go one after another (each waits for the one before):
// VMMS handles repair events in one transaction at a time and answers 409 when two collide, which
// a real ticket never meets but the worker's parallel sends of a seed's batch do.

const FINISHED = ['CLOSED', 'CANCELLED'] as const;

export async function seedOpenTicketsToVmms(prisma: PrismaClient) {
  const tickets = await prisma.repairTicket.findMany({
    where: {
      repairStatus: { notIn: [...FINISHED] },
      vehicle: { vmmsVehicleId: { not: null } },
    },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      vehicleId: true,
      repairNumber: true,
      repairStatus: true,
      outsideShopName: true,
      vehicle: { select: { vmmsVehicleId: true } },
    },
  });

  // The sent-looking OPENED rows of the referral tickets never reached VMMS: replace them
  await prisma.delivery.deleteMany({
    where: {
      kind: 'REPAIR_EVENT',
      repairTicketId: { in: tickets.map((t) => t.id) },
    },
  });
  const taken = new Set<string>();
  const rows: Prisma.DeliveryCreateManyInput[] = [];
  let queued = 0;
  const base = Date.now();
  let step = 0;
  for (const ticket of tickets) {
    if (taken.has(ticket.vehicleId)) continue;
    taken.add(ticket.vehicleId);
    queued++;
    const message = (eventType: 'OPENED' | 'STATUS_UPDATED') => {
      const id = randomUUID();
      const at = new Date(base + step++);
      const repairStatus =
        eventType === 'OPENED' ? 'OPEN' : vmmsRepairStatus(ticket.repairStatus);
      const payload: Record<string, unknown> = {
        repairTicketId: ticket.id,
        repairTicketNumber: ticket.repairNumber,
        eventType,
        repairStatus,
        vmmsVehicleId: ticket.vehicle.vmmsVehicleId,
        maintenanceScheduleIds: [],
        acceptedReferralIds: [],
        occurredAt: at.toISOString(),
        eventId: id,
      };
      // VMMS requires the shop with OUTSOURCED; the seed's reading is left out (VMMS may hold a later one)
      if (repairStatus === 'OUTSOURCED' && ticket.outsideShopName) {
        payload.outsideShopName = ticket.outsideShopName;
      }
      return { id, at, payload };
    };
    const opened = message('OPENED');
    rows.push({
      id: opened.id,
      target: 'VMMS',
      kind: 'REPAIR_EVENT',
      payload: opened.payload as Prisma.InputJsonObject,
      repairTicketId: ticket.id,
      createdAt: opened.at,
      nextAttemptAt: opened.at,
    });
    if (ticket.repairStatus !== 'OPEN') {
      const moved = message('STATUS_UPDATED');
      rows.push({
        id: moved.id,
        target: 'VMMS',
        kind: 'REPAIR_EVENT',
        payload: moved.payload as Prisma.InputJsonObject,
        repairTicketId: ticket.id,
        createdAt: moved.at,
        nextAttemptAt: moved.at,
      });
    }
  }
  rows.forEach((row, i) => {
    if (i > 0) row.waitsForId = rows[i - 1].id;
  });
  if (rows.length) await prisma.delivery.createMany({ data: rows });
  console.log(
    `  ${queued} open tickets queued to VMMS, one per truck (${rows.length} messages)\n`,
  );
}
