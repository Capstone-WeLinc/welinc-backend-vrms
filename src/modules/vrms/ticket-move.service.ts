import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { subject } from '@casl/ability';
import { RepairStatus, type RepairTicket } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import {
  NotificationsService,
  personActor,
} from '../notifications/notifications.service';
import { applyStatusMove } from './apply-status-move';
import {
  Actor,
  auditData,
  garageEvent,
  mechanicsChangedEvent,
  stampedAt,
} from './audit-events';
import type { MoveGarageDto } from './dto/move-garage.dto';
import { ticketInclude } from './repairs.service';
import { endClocks } from './time-log/clock-writes';
import { closeWaitingTransfer } from './transfers/close-waiting-transfer';
import { assertFresh, stampEdit } from './ticket-edits';
import { assertTicketAction, assertTicketReadable } from './ticket-access';
import { findMove } from './ticket-transitions';

/** Spec 0046, AC-17: the statuses a ticket can move from. Later ones must be settled first. */
export const MOVABLE_STATUSES: RepairStatus[] = [
  RepairStatus.OPEN,
  RepairStatus.ASSIGNED,
  RepairStatus.IN_PROGRESS,
  RepairStatus.ON_HOLD,
];

export const CANT_MOVE_NOW_MESSAGE =
  'This ticket can only move while it is Open, Assigned, In progress or On hold. At an outside shop, bring the truck back first. For verification, sign off or send it back first.';

/** Spec 0046, AC-17 and AC-18: moving a ticket to another garage. */
@Injectable()
export class TicketMoveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  async move(id: string, dto: MoveGarageDto, user: Actor, ability: AppAbility) {
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id },
      include: ticketInclude,
    });
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    assertTicketReadable(
      ability,
      ticket,
      'You are not assigned to this repair ticket',
    );
    assertTicketAction(ability, ticket, 'assign');
    assertFresh(ticket, dto.lastUpdatedAt);
    if (!MOVABLE_STATUSES.includes(ticket.repairStatus)) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CANT_MOVE_NOW',
        message: CANT_MOVE_NOW_MESSAGE,
      });
    }
    if (dto.garageId === ticket.garageId) {
      throw new BadRequestException('The ticket is already at that garage.');
    }
    const target = await this.prisma.garage.findFirst({
      where: { id: dto.garageId, deletedAt: null },
      select: { id: true, name: true },
    });
    if (!target) throw new BadRequestException('Garage not found');

    const reason = dto.reason.trim();
    const current = ticket.assignments.map((a) => a.mechanic);
    const takeOff = !dto.keepMechanics && current.length > 0;
    // Taking the last mechanic off an Assigned ticket reopens it (M2), as the mechanics edit does
    const reopen =
      takeOff && ticket.repairStatus === RepairStatus.ASSIGNED
        ? findMove(RepairStatus.ASSIGNED, RepairStatus.OPEN)
        : null;

    const now = new Date();
    const moveEvent = garageEvent(ticket.garage.name, target.name, reason);
    const offEvent = takeOff
      ? mechanicsChangedEvent(
          'removed',
          current.map((m) => m.name),
          reopen ? { from: ticket.repairStatus, to: RepairStatus.OPEN } : null,
          reason,
        )
      : null;
    const moveAt = stampedAt(now, 0);
    const offAt = stampedAt(now, 1);
    const activityAt = offEvent ? offAt : moveAt;

    const updated = await this.prisma.$transaction(async (tx) => {
      await stampEdit(
        tx,
        ticket,
        user,
        now,
        { garageId: target.id },
        activityAt,
      );
      await tx.auditLog.create({
        data: {
          repairTicketId: id,
          ...auditData(user, moveEvent, moveAt),
        },
      });
      if (takeOff && offEvent) {
        const ids = current.map((m) => m.id);
        await tx.ticketAssignment.deleteMany({
          where: { repairTicketId: id, mechanicId: { in: ids } },
        });
        await endClocks(
          tx,
          { repairTicketId: id, mechanicId: { in: ids } },
          'UNASSIGNED',
          now,
        );
        await closeWaitingTransfer(
          tx,
          id,
          'REQUESTER_REMOVED',
          stampedAt(now, 2),
          ids,
        );
        if (reopen) {
          await applyStatusMove(
            tx,
            { ...ticket, updatedAt: now },
            reopen,
            user,
            null,
            now,
            { audit: offEvent, auditAt: offAt, activityAt },
          );
        } else {
          await tx.auditLog.create({
            data: {
              repairTicketId: id,
              ...auditData(user, offEvent, offAt),
            },
          });
        }
      }
      await this.notifications.notify(tx, personActor(user), [
        {
          type: 'ticket.moved_garage',
          ticketId: id,
          data: {
            garage: target.name,
            fromGarage: ticket.garage.name,
            reason,
          },
        },
        ...(takeOff
          ? [
              {
                type: 'ticket.unassigned' as const,
                ticketId: id,
                mechanicIds: current.map((m) => m.id),
              },
            ]
          : []),
      ]);
      return tx.repairTicket.findUniqueOrThrow({
        where: { id },
        include: ticketInclude,
      });
    });

    return {
      id: updated.id,
      repairNumber: updated.repairNumber,
      garage: { id: target.id, name: target.name },
      // AC-18: false sends a limited person back to Repairs
      canOpen: ability.can(
        'read',
        subject('RepairTicket', updated as unknown as RepairTicket),
      ),
    };
  }
}
