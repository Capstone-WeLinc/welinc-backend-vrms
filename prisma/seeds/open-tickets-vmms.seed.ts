import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { vmmsRepairStatus } from '../../src/modules/integrations/vmms-repair-events';

// VMMS sets a truck Under Repair when VRMS tells it a ticket opened. The seed writes tickets
// straight into the database, so VMMS never hears of the open ones and shows their trucks as
// Available. This queues the same messages a real ticket would (OPENED, then its status) as
// pending, and VRMS's delivery worker sends them like any other. Tickets that already have a
// repair message (the referral ones, written as sent) are left alone.

const FINISHED = ['CLOSED', 'CANCELLED'] as const;

export async function seedOpenTicketsToVmms(prisma: PrismaClient) {
  const sentFor = await prisma.delivery.findMany({
    where: { kind: 'REPAIR_EVENT', repairTicketId: { not: null } },
    select: { repairTicketId: true },
    distinct: ['repairTicketId'],
  });
  const known = new Set(sentFor.map((d) => d.repairTicketId));
  const tickets = await prisma.repairTicket.findMany({
    where: {
      repairStatus: { notIn: [...FINISHED] },
      vehicle: { vmmsVehicleId: { not: null } },
    },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      repairNumber: true,
      repairStatus: true,
      outsideShopName: true,
      vehicle: { select: { vmmsVehicleId: true } },
    },
  });

  const rows: Prisma.DeliveryCreateManyInput[] = [];
  const base = Date.now();
  let step = 0;
  for (const ticket of tickets) {
    if (known.has(ticket.id)) continue;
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
        waitsForId: opened.id,
        createdAt: moved.at,
        nextAttemptAt: moved.at,
      });
    }
  }
  if (rows.length) await prisma.delivery.createMany({ data: rows });
  console.log(
    `  ${tickets.length - tickets.filter((t) => known.has(t.id)).length} open tickets queued to VMMS (${rows.length} messages)\n`,
  );
}
