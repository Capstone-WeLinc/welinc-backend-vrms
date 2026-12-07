import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../shared/prisma.service';
import { SettingsService } from '../../../settings/settings.service';
import type { AuthUser } from '../../../auth/account-check';
import { publish } from '../../notifications/notify-channel';
import { endEntry, lockPerson, placeClock, Trim } from './clock-writes';
import { entryInclude, presentEntry } from './time-log-view';
import {
  CLOCK_SKEW_MS,
  earliest,
  fitToPeriod,
  manilaDayStart,
  progressPeriods,
  secondsBetween,
} from './time-rules';
import type { PauseTimeDto, StartTimeDto } from './time-log.dto';

const refusal = (statusCode: number, code: string, message: string) => ({
  statusCode,
  code,
  message,
});

const notAssigned = () =>
  new ForbiddenException(
    refusal(403, 'NOT_ASSIGNED', "You're not on this ticket."),
  );
const notInProgress = () =>
  new ConflictException(
    refusal(
      409,
      'TICKET_NOT_IN_PROGRESS',
      'The clock only runs while the ticket is In progress.',
    ),
  );
const nothingLeft = () =>
  new ConflictException(
    refusal(409, 'NOTHING_LEFT', 'You already had time logged then.'),
  );
const entryNotFound = () =>
  new NotFoundException(
    refusal(404, 'ENTRY_NOT_FOUND', 'Time entry not found.'),
  );

const iso = (trims: Trim[]) =>
  trims.map((t) => ({ from: t.from.toISOString(), to: t.to.toISOString() }));

/** AC-1 to AC-5, AC-11, AC-12: a mechanic's own Start and Pause. */
@Injectable()
export class TimeLogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  capRules() {
    return {
      shiftEndMinutes: this.settings.get('timelog.shift_end'),
      overtimeHours: this.settings.get('timelog.overtime_max_hours'),
    };
  }

  async start(ticketId: string, dto: StartTimeDto, user: AuthUser) {
    return this.prisma.$transaction(async (tx) => {
      // The ticket row first (the lock a status move takes), then the person: a start can't
      // slip past a move that leaves In progress
      await tx.$queryRaw`SELECT id FROM repair_tickets WHERE id = ${ticketId}::uuid FOR NO KEY UPDATE`;
      const ticket = await tx.repairTicket.findUnique({
        where: { id: ticketId },
        select: {
          repairStatus: true,
          workStartedAt: true,
          closedAt: true,
          statusChangedAt: true,
          assignments: {
            select: {
              mechanicId: true,
              assignedAt: true,
              mechanic: { select: { authUserId: true } },
            },
          },
        },
      });
      if (!ticket) throw new NotFoundException('Repair ticket not found');
      const now = new Date();

      // A start sent again answers what it made, whatever happened to the ticket since
      const existing = await tx.timeEntry.findUnique({
        where: { id: dto.entryId },
        include: entryInclude,
      });
      if (existing) {
        if (
          existing.mechanic.authUserId !== user.sub ||
          existing.repairTicketId !== ticketId
        ) {
          throw new ConflictException(
            refusal(409, 'ENTRY_ID_TAKEN', 'That entry id is already used.'),
          );
        }
        return {
          entry: presentEntry(existing, now),
          alreadyRunning: false,
          switched: null,
          adjusted: existing.adjusted,
          trimmed: [],
        };
      }

      const mine = ticket.assignments.find(
        (a) => a.mechanic.authUserId === user.sub,
      );
      if (!mine) throw notAssigned();

      let at = dto.at ? new Date(dto.at) : now;
      let adjusted = false;
      if (at.getTime() > now.getTime() + CLOCK_SKEW_MS) {
        at = now;
        adjusted = true;
      }
      const tapped =
        dto.backdated && dto.tappedAt
          ? earliest(new Date(dto.tappedAt), now)!
          : null;
      if (dto.backdated) {
        const furthest =
          (tapped ?? now).getTime() -
          this.settings.get('timelog.backdate_max_minutes') * 60_000;
        // The skew covers the moment between the prompt and the tap
        if (at.getTime() < furthest - CLOCK_SKEW_MS) {
          throw new BadRequestException(
            refusal(
              400,
              'BACKDATE_TOO_FAR',
              'That start is too far back to claim.',
            ),
          );
        }
      }
      const sentLate = dto.backdated ? tapped : at;
      const offline =
        sentLate !== null && now.getTime() - sentLate.getTime() > CLOCK_SKEW_MS;

      const rows = await tx.auditLog.findMany({
        where: { repairTicketId: ticketId },
        select: { changes: true, createdAt: true },
      });
      const period = fitToPeriod(progressPeriods(rows, ticket), at);
      if (!period) throw notInProgress();
      let from = period.from;
      if (from < mine.assignedAt) from = mine.assignedAt;
      adjusted ||= from > at;

      const placed = await placeClock(tx, {
        id: dto.entryId,
        ticketId,
        mechanicId: mine.mechanicId,
        start: from,
        periodEnd: period.to,
        source: dto.source,
        rules: this.capRules(),
        offline,
        adjusted,
        backdated: dto.backdated ?? false,
      });
      if (placed.outcome === 'nothingLeft') throw nothingLeft();

      const entry = await tx.timeEntry.findUniqueOrThrow({
        where: {
          id: placed.outcome === 'started' ? placed.entry.id : placed.entryId,
        },
        include: entryInclude,
      });
      if (placed.outcome === 'alreadyRunning') {
        return {
          entry: presentEntry(entry, now),
          alreadyRunning: true,
          switched: null,
          adjusted: false,
          trimmed: [],
        };
      }
      const other = placed.switched
        ? await tx.repairTicket.findUnique({
            where: { id: placed.switched.ticketId },
            select: { vehicle: { select: { plateNumber: true } } },
          })
        : null;
      await publish(tx, [
        {
          k: 'ticket',
          t: [ticketId, ...(placed.switched ? [placed.switched.ticketId] : [])],
        },
      ]);
      return {
        entry: presentEntry(entry, now),
        alreadyRunning: false,
        switched: placed.switched
          ? { ...placed.switched, plate: other?.vehicle.plateNumber ?? null }
          : null,
        adjusted: placed.adjusted,
        trimmed: iso(placed.trimmed),
      };
    });
  }

  /** AC-4, AC-12: only the entry's own person, at any time; an end only ever moves earlier. */
  async pause(ticketId: string, dto: PauseTimeDto, user: AuthUser) {
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.timeEntry.findUnique({
        where: { id: dto.entryId },
        include: entryInclude,
      });
      if (
        !found ||
        found.repairTicketId !== ticketId ||
        found.mechanic.authUserId !== user.sub
      ) {
        throw entryNotFound();
      }
      await lockPerson(tx, found.mechanicId);
      const entry = await tx.timeEntry.findUnique({
        where: { id: dto.entryId },
        include: entryInclude,
      });
      if (!entry) throw entryNotFound();
      const now = new Date();

      let at = dto.at ? new Date(dto.at) : now;
      let adjusted = false;
      if (at.getTime() > now.getTime() + CLOCK_SKEW_MS) {
        at = now;
        adjusted = true;
      }
      const offline = now.getTime() - at.getTime() > CLOCK_SKEW_MS;
      const unchanged = {
        entry: presentEntry(entry, now),
        deleted: false,
        adjusted: false,
        trimmed: [] as ReturnType<typeof iso>,
      };

      if (entry.removedAt) return unchanged;
      if (entry.endedAt && at >= entry.endedAt) {
        // It already ended where a later clock of theirs begins
        const trimmed =
          entry.endReason === 'SWITCH' &&
          at.getTime() - entry.endedAt.getTime() > 1000
            ? iso([{ from: entry.endedAt, to: at }])
            : [];
        return { ...unchanged, trimmed };
      }
      adjusted ||= at > entry.capAt;

      const ended = await endEntry(tx, entry, at, 'PAUSE', dto.source, {
        offline,
        adjusted,
      });
      await publish(tx, [{ k: 'ticket', t: [ticketId] }]);
      return {
        entry: ended
          ? presentEntry({ ...ended, mechanic: entry.mechanic }, now)
          : null,
        deleted: ended === null,
        adjusted,
        trimmed: [] as ReturnType<typeof iso>,
      };
    });
  }

  /** AC-16: the caller's time today (Philippine day), the running clock included. */
  async today(user: AuthUser) {
    const now = new Date();
    const dayStart = manilaDayStart(now);
    const entries = await this.prisma.timeEntry.findMany({
      where: {
        mechanic: { authUserId: user.sub },
        removedAt: null,
        OR: [{ endedAt: null }, { endedAt: { gt: dayStart } }],
      },
      include: {
        repairTicket: {
          select: { vehicle: { select: { plateNumber: true } } },
        },
      },
    });
    const seconds = entries.reduce(
      (sum, e) =>
        sum +
        secondsBetween(
          e.startedAt > dayStart ? e.startedAt : dayStart,
          e.endedAt ?? now,
        ),
      0,
    );
    const running = entries.find((e) => e.endedAt === null);
    return {
      seconds,
      running: running
        ? {
            entryId: running.id,
            ticketId: running.repairTicketId,
            plate: running.repairTicket.vehicle.plateNumber,
            startedAt: running.startedAt.toISOString(),
          }
        : null,
    };
  }
}
