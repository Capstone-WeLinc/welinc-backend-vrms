import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../shared/prisma.service';
import {
  auditData,
  costEvent,
  lockedEvent,
  stampedAt,
  storedCosts,
  type Actor,
} from '../audit-events';
import type { AddHoldPartsDto } from '../dto/holds.dto';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { RepairsService, ticketInclude } from '../repairs.service';
import { STALE_TICKET } from '../ticket-knowledge';
import { assertFresh } from '../ticket-edits';
import { assertTicketAction } from '../ticket-access';
import { isFinished } from '../ticket-statuses';
import { ticketTotal } from '../ticket-total';
import { holdInvalid } from './hold-rules';
import {
  COSTS_STATUS_REFUSAL,
  costsEditable,
  partsToAddWhere,
} from './hold-view';

/** AC-18: a line taken by someone else, or dismissed, since the dialog opened. */
export const HOLD_PART_TAKEN = {
  statusCode: 409,
  code: 'HOLD_PART_TAKEN',
  message: 'Someone already added or dismissed this part. Reload the ticket.',
};

/**
 * Spec 0049, AC-18: the parts a hold waited for become cost lines once the hold is over. Ticked
 * lines are appended as `RepairPart` rows under the costs save's own rules (editable statuses,
 * the lock, the stale check, `ticketTotal`, one COST_UPDATE row, the relock of an unlocked
 * ticket); unticked ones can be dismissed. Lines of a rejected or cancelled hold are never offered.
 */
@Injectable()
export class HoldPartsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repairs: RepairsService,
  ) {}

  async add(
    id: string,
    dto: AddHoldPartsDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id },
      include: ticketInclude,
    });
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    // Spec 0046, AC-3: the key alone is not enough; the ticket must be in the caller's garages
    assertTicketAction(ability, ticket, 'editCosts');
    assertFresh(ticket, dto.lastUpdatedAt);
    this.assertEditable(ticket);

    const dismiss = dto.dismiss ?? [];
    const lineIds = dto.lines.map((l) => l.holdPartId);
    const wanted = [...lineIds, ...dismiss];
    if (wanted.length === 0) {
      throw holdInvalid({ lines: 'Pick a part to add or dismiss' });
    }
    if (new Set(wanted).size !== wanted.length) {
      throw holdInvalid({ lines: 'Each part may appear once' });
    }
    const offered = await this.prisma.ticketHoldPart.findMany({
      where: { id: { in: wanted }, ...partsToAddWhere(id) },
      select: { id: true, name: true, partId: true },
    });
    if (offered.length !== wanted.length) {
      throw holdInvalid({
        lines: 'A part is not waiting to be added on this ticket',
      });
    }
    const byId = new Map(offered.map((p) => [p.id, p]));

    const newLines = dto.lines.map((line) => ({
      holdPartId: line.holdPartId,
      description: byId.get(line.holdPartId)!.name,
      // Spec 0051, AC-11: the cost line keeps the hold part's Parts list link
      partId: byId.get(line.holdPartId)!.partId,
      unitCost: line.unitCost,
      quantity: line.quantity,
      subtotal: line.unitCost * line.quantity,
    }));
    const before = storedCosts(ticket);
    const partsCost =
      ticket.repairParts.reduce((sum, p) => sum + Number(p.subtotal), 0) +
      newLines.reduce((sum, l) => sum + l.subtotal, 0);
    const laborCost = Number(ticket.laborCost ?? 0);
    const totalCost = ticketTotal(partsCost, laborCost, ticket.outsourcedCost);
    const note = ticket.isUnlocked ? ticket.unlockReason : null;
    const events =
      newLines.length === 0
        ? []
        : [
            costEvent(
              before,
              {
                partsCost,
                laborCost,
                outsourcedCost: before.outsourcedCost,
                totalCost,
                isLumpSum: false,
              },
              note,
            ),
            ...(ticket.isUnlocked ? [lockedEvent()] : []),
          ].filter((e) => e.changes.length > 0);
    const now = new Date();
    const rows = events.map((event, i) => ({
      repairTicketId: id,
      ...auditData(user, event, stampedAt(now, i)),
    }));

    await this.prisma.$transaction(async (tx) => {
      // The stale check again, first: only the loaded updatedAt may move on
      const { count } = await tx.repairTicket.updateMany({
        where: { id, updatedAt: ticket.updatedAt },
        data: {
          updatedAt: now,
          ...(newLines.length > 0 && {
            partsCost,
            laborCost,
            totalCost,
            isUnlocked: false,
          }),
          ...(rows.length > 0 && {
            lastActivityAt: rows[rows.length - 1].createdAt,
          }),
        },
      });
      if (count === 0) throw new ConflictException(STALE_TICKET);

      for (const line of newLines) {
        const part = await tx.repairPart.create({
          data: {
            repairTicketId: id,
            description: line.description,
            unitCost: line.unitCost,
            quantity: line.quantity,
            subtotal: line.subtotal,
            partId: line.partId,
          },
          select: { id: true },
        });
        // A line moves once: never added twice, never added after a dismiss
        const taken = await tx.ticketHoldPart.updateMany({
          where: { id: line.holdPartId, addedAt: null, dismissedAt: null },
          data: { repairPartId: part.id, addedAt: now },
        });
        if (taken.count !== 1) throw new ConflictException(HOLD_PART_TAKEN);
      }
      if (dismiss.length > 0) {
        const dismissed = await tx.ticketHoldPart.updateMany({
          where: { id: { in: dismiss }, addedAt: null, dismissedAt: null },
          data: { dismissedAt: now },
        });
        if (dismissed.count !== dismiss.length) {
          throw new ConflictException(HOLD_PART_TAKEN);
        }
      }
      for (const data of rows) await tx.auditLog.create({ data });
    });

    const updated = await this.prisma.repairTicket.findUniqueOrThrow({
      where: { id },
      include: ticketInclude,
    });
    return this.repairs.present(updated, ability);
  }

  /** The costs save's rules (repairs.service updateCosts), plus itemized costs to append to. */
  private assertEditable(ticket: {
    repairStatus: Parameters<typeof costsEditable>[0]['repairStatus'];
    isUnlocked: boolean;
    isLumpSum: boolean;
  }) {
    if (costsEditable(ticket)) return;
    if (isFinished(ticket.repairStatus) && !ticket.isUnlocked) {
      throw new BadRequestException(
        'This ticket is locked. You must unlock the ticket first to edit costs.',
      );
    }
    if (ticket.isLumpSum) {
      throw new BadRequestException(
        'The costs are a lump sum. Switch them to itemized to add parts.',
      );
    }
    throw new BadRequestException(COSTS_STATUS_REFUSAL);
  }
}
