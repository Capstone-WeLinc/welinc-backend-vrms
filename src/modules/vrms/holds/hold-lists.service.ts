import { accessibleBy } from '@casl/prisma';
import { Injectable, NotFoundException } from '@nestjs/common';
import { HoldDecision, Prisma } from '@prisma/client';
import {
  abilityUserId,
  type AppAbility,
} from '../../../auth/permissions/ability.factory';
import { PrismaService } from '../../../shared/prisma.service';
import { assertTicketReadable, pickedTicketWhere } from '../ticket-access';
import { holdIsLate } from './hold-rules';
import { partsToAddWhere } from './hold-view';

/** One hold part line, as both reads answer it. */
export type HoldPartItem = {
  id: string;
  holdId: string;
  name: string;
  quantity: number;
  supplier: string | null;
  partId: string | null;
};

/** AC-23: an undecided hold, open or ended, for the chief's To check list. */
export type HoldToDecideItem = {
  holdId: string;
  ticketId: string;
  plate: string;
  reasonName: string;
  reasonCode: string | null;
  requestedByName: string;
  startedAt: string;
  endedAt: string | null;
  expectedAt: string;
  late: boolean;
  parts: HoldPartItem[];
};

/** A long list is a data problem, not a screen; the oldest come first. */
const TO_DECIDE_LIMIT = 200;

const partSelect = {
  id: true,
  holdId: true,
  name: true,
  quantity: true,
  supplier: true,
  partId: true,
} satisfies Prisma.TicketHoldPartSelect;

/**
 * Spec 0049: the reads behind AC-18 (the hold part lines a ticket offers as cost lines) and AC-23
 * (the holds the caller may still confirm or reject). The writes are in HoldsService and
 * HoldPartsService.
 */
@Injectable()
export class HoldListsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * AC-18: the lines of resumed, outsourced or overridden holds not yet added or dismissed, never
   * those of a rejected hold. Readable by whoever may read the ticket; adding them is the add
   * route's own right (`ticket.costs.edit`).
   */
  async partsToAdd(
    ticketId: string,
    ability: AppAbility,
  ): Promise<HoldPartItem[]> {
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id: ticketId },
      include: { garage: { select: { name: true } } },
    });
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    assertTicketReadable(
      ability,
      ticket,
      'You are not assigned to this repair ticket',
    );
    return this.prisma.ticketHoldPart.findMany({
      where: partsToAddWhere(ticketId),
      orderBy: [{ hold: { startedAt: 'asc' } }, { name: 'asc' }, { id: 'asc' }],
      select: partSelect,
    });
  }

  /**
   * AC-23 (and AC-9's rules, as `mayDecide`): undecided holds, open or ended, on tickets in the
   * garages where the caller approves holds, minus the caller's own; the top bar's garage narrows
   * it. Oldest start first.
   */
  async toDecide(
    ability: AppAbility,
    garageId?: string,
    now = new Date(),
  ): Promise<HoldToDecideItem[]> {
    if (!ability.can('approveHold', 'RepairTicket')) return [];
    const userId = abilityUserId(ability);
    const rows = await this.prisma.ticketHold.findMany({
      where: {
        decision: HoldDecision.PENDING,
        ...(userId && { requestedByUserId: { not: userId } }),
        repairTicket: {
          AND: [
            accessibleBy(ability, 'approveHold').ofType('RepairTicket'),
            pickedTicketWhere(ability, garageId),
          ],
        },
      },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
      take: TO_DECIDE_LIMIT,
      select: {
        id: true,
        repairTicketId: true,
        reasonName: true,
        requestedByName: true,
        startedAt: true,
        endedAt: true,
        expectedAt: true,
        reason: { select: { code: true } },
        repairTicket: {
          select: { vehicle: { select: { plateNumber: true } } },
        },
        parts: {
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          select: partSelect,
        },
      },
    });
    return rows.map((h) => ({
      holdId: h.id,
      ticketId: h.repairTicketId,
      plate: h.repairTicket.vehicle.plateNumber,
      reasonName: h.reasonName,
      reasonCode: h.reason.code,
      requestedByName: h.requestedByName,
      startedAt: h.startedAt.toISOString(),
      endedAt: h.endedAt?.toISOString() ?? null,
      expectedAt: h.expectedAt.toISOString(),
      // AC-24's rule: late when it ended, or is still open, after its expected date
      late: holdIsLate(h, h.endedAt ?? now),
      parts: h.parts,
    }));
  }
}
