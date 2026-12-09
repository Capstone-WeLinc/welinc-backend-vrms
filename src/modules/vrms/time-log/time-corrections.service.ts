import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { subject } from '@casl/ability';
import { PrismaService } from '../../../shared/prisma.service';
import { SettingsService } from '../../../settings/settings.service';
import type { AuthUser } from '../../../auth/account-check';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { DENIED } from '../../../auth/permissions/permissions.guard';
import { AuditEventData, auditData, timeEvent, whoName } from '../audit-events';
import { isFinished } from '../ticket-statuses';
import { lockPerson } from './clock-writes';
import { writeLoggedHours } from './split-hours';
import { entryInclude, EntryRow, presentEntry } from './time-log-view';
import { capAt, CLOCK_SKEW_MS } from './time-rules';
import type {
  AddEntryDto,
  CorrectEntryDto,
  EntryReasonDto,
} from './time-log.dto';

const refusal = (statusCode: number, code: string, message: string) => ({
  statusCode,
  code,
  message,
});

type Ticket = Prisma.RepairTicketGetPayload<{
  include: {
    assignments: { include: { mechanic: { select: { authUserId: true } } } };
  };
}>;

/**
 * Spec 0039, AC-27 to AC-29: a chief or admin fixing another person's time, each change with a
 * reason and an audit row. These skip the In progress and assignment clamps; they stay inside the
 * ticket's life and never overlap.
 */
@Injectable()
export class TimeCorrectionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  add(ticketId: string, dto: AddEntryDto, user: AuthUser, can: AppAbility) {
    return this.change(
      ticketId,
      dto.reason,
      user,
      can,
      async (tx, ticket, now) => {
        const person = await tx.mechanic.findUnique({
          where: { id: dto.mechanicId },
          select: { id: true, name: true, authUserId: true },
        });
        const onTicket =
          person &&
          (ticket.assignments.some((a) => a.mechanicId === person.id) ||
            (
              await tx.timeEntry.findMany({
                where: { repairTicketId: ticket.id, mechanicId: person.id },
              })
            ).length > 0);
        if (!person || !onTicket) {
          throw new BadRequestException(
            refusal(400, 'NOT_ON_TICKET', "That person isn't on this ticket."),
          );
        }
        this.notOwn(person.authUserId, user);
        const start = new Date(dto.startedAt);
        const end = new Date(dto.endedAt);
        await lockPerson(tx, person.id);
        await this.checkSpan(tx, ticket, person.id, start, end, now);
        const entry = await tx.timeEntry.create({
          data: {
            repairTicketId: ticket.id,
            mechanicId: person.id,
            startedAt: start,
            endedAt: end,
            capAt: this.capFor(start, end),
            startSource: 'CHIEF',
            endSource: 'CHIEF',
            endReason: 'CORRECTED',
            ...this.correctedBy(user, now),
          },
          include: entryInclude,
        });
        return {
          entry,
          event: timeEvent('TIME_ADDED', person.name, null, entry, dto.reason),
        };
      },
    );
  }

  correct(
    ticketId: string,
    entryId: string,
    dto: CorrectEntryDto,
    user: AuthUser,
    can: AppAbility,
  ) {
    return this.change(
      ticketId,
      dto.reason,
      user,
      can,
      async (tx, ticket, now) => {
        const before = await this.loadEntry(tx, ticket.id, entryId, user);
        const start = dto.startedAt
          ? new Date(dto.startedAt)
          : before.startedAt;
        const end = dto.endedAt ? new Date(dto.endedAt) : before.endedAt;
        const startMoved = start.getTime() !== before.startedAt.getTime();
        const endMoved = end?.getTime() !== before.endedAt?.getTime();
        if (!startMoved && !endMoved) {
          throw new BadRequestException(
            refusal(400, 'NOTHING_CHANGED', 'Change the start or the end.'),
          );
        }
        await this.checkSpan(
          tx,
          ticket,
          before.mechanicId,
          start,
          end,
          now,
          entryId,
        );
        const entry = await tx.timeEntry.update({
          where: { id: entryId },
          data: {
            startedAt: start,
            endedAt: end,
            capAt: this.capFor(start, end),
            ...(startMoved && { startSource: 'CHIEF' as const }),
            ...(endMoved && {
              endSource: 'CHIEF' as const,
              endReason: 'CORRECTED' as const,
            }),
            ...this.correctedBy(user, now),
          },
          include: entryInclude,
        });
        return {
          entry,
          event: timeEvent(
            'TIME_CORRECTED',
            before.mechanic.name,
            before,
            entry,
            dto.reason,
          ),
        };
      },
    );
  }

  stop(
    ticketId: string,
    entryId: string,
    dto: EntryReasonDto,
    user: AuthUser,
    can: AppAbility,
  ) {
    return this.change(
      ticketId,
      dto.reason,
      user,
      can,
      async (tx, ticket, now) => {
        const before = await this.loadEntry(tx, ticket.id, entryId, user);
        if (before.endedAt) {
          throw new ConflictException(
            refusal(409, 'NOT_RUNNING', 'That clock is not running.'),
          );
        }
        const entry = await tx.timeEntry.update({
          where: { id: entryId },
          data: {
            endedAt: this.stopAt(before, now),
            endSource: 'CHIEF',
            endReason: 'CORRECTED',
            ...this.correctedBy(user, now),
          },
          include: entryInclude,
        });
        return {
          entry,
          event: timeEvent(
            'TIME_STOPPED',
            before.mechanic.name,
            before,
            entry,
            dto.reason,
          ),
        };
      },
    );
  }

  remove(
    ticketId: string,
    entryId: string,
    dto: EntryReasonDto,
    user: AuthUser,
    can: AppAbility,
  ) {
    return this.change(
      ticketId,
      dto.reason,
      user,
      can,
      async (tx, ticket, now) => {
        const before = await this.loadEntry(tx, ticket.id, entryId, user);
        const entry = await tx.timeEntry.update({
          where: { id: entryId },
          data: {
            // A removed running clock stops too
            ...(!before.endedAt && {
              endedAt: this.stopAt(before, now),
              endSource: 'CHIEF' as const,
              endReason: 'CORRECTED' as const,
            }),
            removedAt: now,
            removedByUserId: user.sub,
            removedByName: whoName(user),
            removeReason: dto.reason.trim(),
          },
          include: entryInclude,
        });
        return {
          entry,
          event: timeEvent(
            'TIME_REMOVED',
            before.mechanic.name,
            before,
            null,
            dto.reason,
          ),
        };
      },
    );
  }

  /** The shape every fix shares: the ticket lock and rules, the change, its audit row. */
  private async change(
    ticketId: string,
    reason: string,
    user: AuthUser,
    ability: AppAbility,
    write: (
      tx: Prisma.TransactionClient,
      ticket: Ticket,
      now: Date,
    ) => Promise<{ entry: EntryRow; event: AuditEventData }>,
  ) {
    if (reason.trim().length < 5) {
      throw new BadRequestException(
        refusal(400, 'REASON_REQUIRED', 'Say why (5 to 500 characters).'),
      );
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM repair_tickets WHERE id = ${ticketId}::uuid FOR NO KEY UPDATE`;
      const ticket = await tx.repairTicket.findUnique({
        where: { id: ticketId },
        include: {
          assignments: {
            include: { mechanic: { select: { authUserId: true } } },
          },
        },
      });
      if (!ticket) throw new NotFoundException('Repair ticket not found');
      if (!ability.can('read', subject('RepairTicket', ticket))) {
        throw new ForbiddenException(
          'You are not assigned to this repair ticket',
        );
      }
      // Spec 0046, Coverage: time fixes are checked on the ticket, so a garage limit applies
      if (!ability.can('manageTime', subject('RepairTicket', ticket))) {
        throw new ForbiddenException(DENIED);
      }
      if (isFinished(ticket.repairStatus) && !ticket.isUnlocked) {
        throw new ConflictException(
          refusal(
            409,
            'TICKET_LOCKED',
            'Closed and Cancelled tickets are locked. An Admin must unlock this ticket first.',
          ),
        );
      }
      const now = new Date();
      const { entry, event } = await write(tx, ticket, now);
      // The audit row's trigger tells open pages (spec 0037)
      await tx.auditLog.create({
        data: { repairTicketId: ticketId, ...auditData(user, event, now) },
      });
      // updatedAt passed as stored, so open ticket edits don't go stale
      await tx.repairTicket.update({
        where: { id: ticketId },
        data: { lastActivityAt: now, updatedAt: ticket.updatedAt },
      });
      // A fix after the send changes what the verify panel compares against
      const sent = await tx.repairIssue.count({
        where: { repairTicketId: ticketId, loggedHours: { not: null } },
      });
      if (sent > 0) await writeLoggedHours(tx, ticketId, now);
      return { entry: presentEntry(entry, now) };
    });
  }

  /** The entry to fix: on this ticket, not removed, never the caller's own (AC-28). */
  private async loadEntry(
    tx: Prisma.TransactionClient,
    ticketId: string,
    entryId: string,
    user: AuthUser,
  ) {
    const found = await tx.timeEntry.findUnique({
      where: { id: entryId },
      include: entryInclude,
    });
    if (!found || found.repairTicketId !== ticketId) {
      throw new NotFoundException(
        refusal(404, 'ENTRY_NOT_FOUND', 'Time entry not found.'),
      );
    }
    this.notOwn(found.mechanic.authUserId, user);
    await lockPerson(tx, found.mechanicId);
    // Read again under the lock
    const entry = await tx.timeEntry.findUniqueOrThrow({
      where: { id: entryId },
      include: entryInclude,
    });
    if (entry.removedAt) {
      throw new ConflictException(
        refusal(409, 'ENTRY_REMOVED', 'That entry was removed.'),
      );
    }
    return entry;
  }

  private notOwn(authUserId: string, user: AuthUser) {
    if (authUserId === user.sub) {
      throw new ForbiddenException(
        refusal(403, 'OWN_ENTRY', 'Someone else has to fix your own time.'),
      );
    }
  }

  private async checkSpan(
    tx: Prisma.TransactionClient,
    ticket: Ticket,
    mechanicId: string,
    start: Date,
    end: Date | null,
    now: Date,
    entryId?: string,
  ) {
    if (end && end <= start) {
      throw new BadRequestException(
        refusal(400, 'END_BEFORE_START', 'The end must be after the start.'),
      );
    }
    const last = isFinished(ticket.repairStatus)
      ? (ticket.closedAt ?? now)
      : new Date(now.getTime() + CLOCK_SKEW_MS);
    if (start < ticket.createdAt || start > last || (end && end > last)) {
      throw new BadRequestException(
        refusal(
          400,
          'OUTSIDE_TICKET',
          "Keep the time between the ticket's start and its end.",
        ),
      );
    }
    const others = await tx.timeEntry.findMany({
      where: {
        mechanicId,
        removedAt: null,
        ...(entryId && { id: { not: entryId } }),
        OR: [{ endedAt: null }, { endedAt: { gt: start } }],
      },
    });
    if (others.some((o) => !end || o.startedAt < end)) {
      throw new ConflictException(
        refusal(
          409,
          'TIME_OVERLAP',
          'That overlaps other time this person logged.',
        ),
      );
    }
  }

  /** A fixed entry may run past the usual cap; an end never sits beyond its own. */
  private capFor(start: Date, end: Date | null): Date {
    const cap = capAt(start, {
      shiftEndMinutes: this.settings.get('timelog.shift_end'),
      overtimeHours: this.settings.get('timelog.overtime_max_hours'),
    });
    return end && end > cap ? end : cap;
  }

  private stopAt(entry: { startedAt: Date; capAt: Date }, now: Date): Date {
    const end = now < entry.capAt ? now : entry.capAt;
    // A clock started within the skew still ends after it began
    return end > entry.startedAt
      ? end
      : new Date(entry.startedAt.getTime() + 1);
  }

  private correctedBy(user: AuthUser, now: Date) {
    return {
      correctedAt: now,
      correctedByUserId: user.sub,
      correctedByName: whoName(user),
    };
  }
}
