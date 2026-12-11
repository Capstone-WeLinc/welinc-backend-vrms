import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ReportSubscription } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { SettingsService } from '../../settings/settings.service';
import { PrismaService } from '../../shared/prisma.service';
import type {
  CreateSubscriptionDto,
  UpdateSubscriptionDto,
} from './dto/subscription.dto';
import { buildContext, canRunReport } from './report-context';
import { findReport } from './report-registry';
import type { Frequency, ReportDefinition } from './report-types';
import { filtersInWords } from './report-words';
import { ReportsService } from './reports.service';
import {
  SavedReportsService,
  type SavedFilters,
} from './saved-reports.service';
import {
  clockText,
  coversFor,
  nextSlot,
  optionsOf,
  type ScheduleOptions,
} from './subscription-schedule';

// Spec 0041, AC-35 and AC-40: a person's subscriptions. Every query is by the caller's own id.

export const SUBSCRIPTION_LIMIT = 20;
const PERIOD_PARAMS = ['period', 'from', 'to'];

/** The stored filters of a ready made subscription: everything but the period. */
export function withoutPeriod(filters: Record<string, unknown>): SavedFilters {
  return Object.fromEntries(
    Object.entries(filters)
      .filter(
        ([name, value]) =>
          !PERIOD_PARAMS.includes(name) && value !== '' && value != null,
      )
      .sort(([a], [b]) => a.localeCompare(b)),
  ) as SavedFilters;
}

@Injectable()
export class SubscriptionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly reports: ReportsService,
    private readonly saved: SavedReportsService,
  ) {}

  /** A report the caller can no longer run is left out (AC-31). */
  async list(userId: string, ability: AppAbility, now = new Date()) {
    const rows = await this.prisma.reportSubscription.findMany({
      where: { userId },
      include: { savedReport: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return Promise.all(
      rows.flatMap((row) => {
        const def = findReport(row.reportKey);
        return def && canRunReport(def, ability)
          ? [this.view(row, def, ability, now)]
          : [];
      }),
    );
  }

  async create(
    dto: CreateSubscriptionDto,
    userId: string,
    ability: AppAbility,
    now = new Date(),
  ) {
    if (!dto.reportKey === !dto.savedReportId) {
      throw new BadRequestException('Send reportKey or savedReportId.');
    }
    let def: ReportDefinition;
    let filters: SavedFilters | null = null;
    if (dto.savedReportId) {
      def = (await this.saved.visible(dto.savedReportId, userId, ability)).def;
    } else {
      def = this.reports.definition(dto.reportKey as string, ability);
      filters = this.checkFilters(def, dto.filters ?? {}, userId, ability, now);
    }
    this.checkFrequency(def, dto.frequency);
    const choices = this.choices(dto.frequency, dto, null);

    const row = await this.prisma.$transaction(async (tx) => {
      // Two requests at once must not both pass the limit or the duplicate check
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`subscriptions:${userId}`}))`;
      const mine = await tx.reportSubscription.findMany({ where: { userId } });
      this.checkDuplicate(mine, {
        reportKey: def.key,
        savedReportId: dto.savedReportId ?? null,
        filters,
        frequency: dto.frequency,
      });
      if (mine.length >= SUBSCRIPTION_LIMIT) {
        throw new UnprocessableEntityException({
          statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
          code: 'SUBSCRIPTION_LIMIT',
          message: `You can have up to ${SUBSCRIPTION_LIMIT} subscriptions. Remove one first.`,
        });
      }
      return tx.reportSubscription.create({
        data: {
          userId,
          reportKey: def.key,
          savedReportId: dto.savedReportId ?? null,
          ...(filters ? { filters } : {}),
          frequency: dto.frequency,
          skipWhenEmpty: dto.skipWhenEmpty ?? false,
          ...choices,
          nextRunAt: this.next(dto.frequency, now, optionsOf(choices)),
        },
        include: { savedReport: true },
      });
    });
    return this.view(row, def, ability, now);
  }

  async update(
    id: string,
    dto: UpdateSubscriptionDto,
    userId: string,
    ability: AppAbility,
    now = new Date(),
  ) {
    const row = await this.own(id, userId);
    const def = this.reports.definition(row.reportKey, ability);
    const changes = dto.frequency && dto.frequency !== row.frequency;
    if (changes) {
      this.checkFrequency(def, dto.frequency as Frequency);
      const mine = await this.prisma.reportSubscription.findMany({
        where: { userId, id: { not: id } },
      });
      this.checkDuplicate(mine, {
        reportKey: row.reportKey,
        savedReportId: row.savedReportId,
        filters: row.filters as SavedFilters | null,
        frequency: dto.frequency as Frequency,
      });
    }
    const frequency = changes ? (dto.frequency as Frequency) : row.frequency;
    // A new cadence drops days that belonged to the old one, unless new ones come with it
    const choices = this.choices(frequency, dto, changes ? null : row);
    const scheduleChanged =
      changes ||
      JSON.stringify(optionsOf(choices)) !== JSON.stringify(optionsOf(row));
    const updated = await this.prisma.reportSubscription.update({
      where: { id },
      data: {
        skipWhenEmpty: dto.skipWhenEmpty ?? row.skipWhenEmpty,
        ...(scheduleChanged
          ? {
              frequency,
              ...choices,
              nextRunAt: this.next(frequency, now, optionsOf(choices)),
              // A new schedule starts its own once per period guard
              lastPeriodFrom: null,
              lastPeriodTo: null,
            }
          : {}),
      },
      include: { savedReport: true },
    });
    return this.view(updated, def, ability, now);
  }

  async remove(id: string, userId: string): Promise<void> {
    await this.own(id, userId);
    await this.prisma.reportSubscription.deleteMany({ where: { id, userId } });
  }

  private async own(id: string, userId: string) {
    const row = await this.prisma.reportSubscription.findUnique({
      where: { id },
    });
    if (!row || row.userId !== userId) {
      throw new NotFoundException('No such subscription.');
    }
    return row;
  }

  private next(frequency: Frequency, now: Date, options?: ScheduleOptions) {
    return nextSlot(
      frequency,
      this.settings.get('reports.subscription_hour'),
      now,
      options,
    );
  }

  /**
   * QA Dec 2026: the schedule's days and time as stored. Days go with DAILY (weekdays only) and
   * WEEKLY, a day of the month with MONTHLY. What the request leaves out keeps `current`'s value,
   * or the default when there is none.
   */
  private choices(
    frequency: Frequency,
    dto: {
      days?: number[];
      monthDay?: number | null;
      sendTime?: string | null;
    },
    current: {
      daysOfWeek: number[];
      dayOfMonth: number | null;
      sendMinute: number | null;
    } | null,
  ) {
    const refuse = (message: string) =>
      new BadRequestException({ code: 'BAD_SCHEDULE', message });
    let daysOfWeek = current?.daysOfWeek ?? [];
    if (dto.days !== undefined) {
      if (dto.days.length && frequency !== 'DAILY' && frequency !== 'WEEKLY') {
        throw refuse('Only daily and weekly reports pick days of the week.');
      }
      daysOfWeek = [...new Set(dto.days)].sort((a, b) => a - b);
      // Every day, or Mondays for a weekly one, is the default
      const everyDay = frequency === 'DAILY' && daysOfWeek.length === 7;
      const mondays =
        frequency === 'WEEKLY' &&
        daysOfWeek.length === 1 &&
        daysOfWeek[0] === 1;
      if (everyDay || mondays) daysOfWeek = [];
    }
    let dayOfMonth = current?.dayOfMonth ?? null;
    if (dto.monthDay !== undefined) {
      if (dto.monthDay !== null && frequency !== 'MONTHLY') {
        throw refuse('Only monthly reports pick a day of the month.');
      }
      dayOfMonth = dto.monthDay === 1 ? null : dto.monthDay;
    }
    let sendMinute = current?.sendMinute ?? null;
    if (dto.sendTime !== undefined) {
      sendMinute = dto.sendTime
        ? Number(dto.sendTime.slice(0, 2)) * 60 + Number(dto.sendTime.slice(3))
        : null;
    }
    return { daysOfWeek, dayOfMonth, sendMinute };
  }

  private checkFrequency(def: ReportDefinition, frequency: Frequency) {
    if (!def.frequencies.includes(frequency)) {
      throw new BadRequestException({
        code: 'FREQUENCY_NOT_ALLOWED',
        message: `${def.title} can't be sent that often.`,
      });
    }
  }

  private checkDuplicate(
    existing: ReportSubscription[],
    wanted: {
      reportKey: string;
      savedReportId: string | null;
      filters: SavedFilters | null;
      frequency: Frequency;
    },
  ) {
    const key = (s: typeof wanted) =>
      JSON.stringify([
        s.reportKey,
        s.savedReportId,
        s.filters && withoutPeriod(s.filters),
        s.frequency,
      ]);
    const same = key(wanted);
    if (existing.some((s) => key(s as unknown as typeof wanted) === same)) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        code: 'DUPLICATE',
        message: 'You already get this report that often.',
      });
    }
  }

  private checkFilters(
    def: ReportDefinition,
    raw: Record<string, unknown>,
    userId: string,
    ability: AppAbility,
    now: Date,
  ): SavedFilters {
    const filters = withoutPeriod(raw);
    for (const [name, value] of Object.entries(filters)) {
      if (
        typeof value !== 'string' ||
        value.length > 2000 ||
        !(def.filters as string[]).includes(name)
      ) {
        throw new BadRequestException({
          code: 'BAD_FILTER',
          message: `${def.title} has no ${name} filter.`,
        });
      }
    }
    // The preview's own value checks
    buildContext(def, filters, ability, userId, now, 0);
    return filters;
  }

  private async view(
    row: ReportSubscription & {
      savedReport: { name: string; filters: unknown } | null;
    },
    def: ReportDefinition,
    ability: AppAbility,
    now: Date,
  ) {
    const filters = withoutPeriod(
      (row.savedReport?.filters ?? row.filters ?? {}) as SavedFilters,
    );
    const ctx = buildContext(def, filters, ability, row.userId, now, 0);
    // The period is the cadence's own, said by `covers`, so only the filters are in words
    const words = (await filtersInWords(this.prisma, def, ctx))
      .split('; ')
      .slice(1)
      .join('; ');
    return {
      id: row.id,
      reportKey: row.reportKey,
      savedReportId: row.savedReportId,
      name: row.savedReport?.name ?? def.title,
      frequency: row.frequency,
      frequencies: def.frequencies,
      filters: words,
      covers: coversFor(def.dateBasis, row.frequency, optionsOf(row)),
      // QA Dec 2026: the schedule's own days and time; sendTime is always the time it goes out
      days: row.daysOfWeek,
      monthDay: row.dayOfMonth,
      sendTime: clockText(
        row.sendMinute ?? this.settings.get('reports.subscription_hour') * 60,
      ),
      customTime: row.sendMinute !== null,
      skipWhenEmpty: row.skipWhenEmpty,
      nextRunAt: row.nextRunAt.toISOString(),
      pausedReason: row.pausedReason,
    };
  }
}
