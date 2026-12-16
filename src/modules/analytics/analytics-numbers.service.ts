import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  canViewCosts,
  garagesOf,
  type AppAbility,
} from '../../auth/permissions/ability.factory';
import { DENIED } from '../../auth/permissions/permissions.guard';
import { ModuleDisabledException } from '../../settings/module-disabled';
import { SettingsService } from '../../settings/settings.service';
import { PrismaService } from '../../shared/prisma.service';
import { holdsAll, scopeSql } from '../reports/report-context';
import {
  queryAiGarageRollups,
  queryAiGuides,
  queryAiIssueTypeRollups,
  queryAiStepRollups,
  queryAiWindowRollups,
  queryAnalyticsChoices,
  queryTicketGarageRollups,
  queryTicketIssueTypeRollups,
  queryTicketModelRollups,
  queryTicketStepRollups,
  queryTicketTrucks,
  queryTicketWindowRollups,
  type FactsContext,
} from './analytics-facts';
import {
  buildAiSeries,
  buildTicketSeries,
  EMPTY_AI_ROLLUP,
  EMPTY_TICKET_ROLLUP,
  measureAiNumber,
  measureTicketNumber,
  NUMBER_KEYS,
  sortBreakdownRows,
  visibleNumberKeys,
  type AnalyticsChoices,
  type AnalyticsGarageRow,
  type AnalyticsIssueTypeRow,
  type AnalyticsModelRow,
  type AnalyticsNumberDetail,
  type AnalyticsNumberSummary,
  type AnalyticsNumbersResponse,
  type AnalyticsQueryParams,
  type NumberKey,
  type TicketNumberKey,
  type TicketRollup,
} from './analytics-numbers';
import {
  buildSteps,
  pickBucket,
  resolveAnalyticsPeriod,
  stepBounds,
  type AnalyticsBucket,
  type DateStep,
} from './analytics-period';
import {
  buildPartsSeries,
  queryKeepOnHand,
  queryLumpSumRepairs,
  queryPartsGarages,
  queryPartsModels,
  queryPartsStepRollups,
  queryPartsWindowRollups,
  queryTopParts,
  type PartsRollup,
} from './analytics-parts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseOptionalString(
  value: unknown,
  code: 'BAD_PERIOD' | 'BAD_FILTER',
  name: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new BadRequestException({ code, message: `${name} must be text.` });
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseOptionalUuid(
  value: unknown,
  name: 'garageId' | 'categoryId',
): string | undefined {
  const text = parseOptionalString(value, 'BAD_FILTER', name);
  if (!text) return undefined;
  if (!UUID.test(text)) {
    throw new BadRequestException({
      code: 'BAD_FILTER',
      message: `${name} holds a value that is not an id.`,
    });
  }
  return text;
}

@Injectable()
export class AnalyticsNumbersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  async choices(
    ability: AppAbility,
    userId: string,
  ): Promise<AnalyticsChoices> {
    this.ensureAnalyticsOn();
    const scope = scopeSql(ability, userId);
    return this.readOnly((tx) =>
      queryAnalyticsChoices(tx, scope, garagesOf(ability)),
    );
  }

  async numbers(
    query: AnalyticsQueryParams,
    ability: AppAbility,
    userId: string,
    now = new Date(),
  ): Promise<AnalyticsNumbersResponse> {
    this.ensureAnalyticsOn();
    const { resolved, ctx } = this.parseContext(query, ability, userId, now);
    const minRepairs = this.settings.get('analytics.min_repairs');
    const aiEnabled = this.settings.isModuleOn('ai');
    const keys = visibleNumberKeys({ showCosts: ctx.showCosts, aiEnabled });
    const ticketKeys = keys.filter(
      (k): k is TicketNumberKey => k !== 'ai' && k !== 'replaced',
    );
    const ticketBuckets = [
      ...new Set(
        ticketKeys.map((k) => pickBucket(k, resolved.from, resolved.to)),
      ),
    ];
    const aiBucket = aiEnabled
      ? pickBucket('ai', resolved.from, resolved.to)
      : null;

    const data = await this.readOnly(async (tx) => {
      const ticketWindows = await queryTicketWindowRollups(tx, ctx);
      const ticketSteps = new Map<
        AnalyticsBucket,
        { steps: DateStep[]; byStep: Map<number, TicketRollup> }
      >();
      for (const bucket of ticketBuckets) {
        const steps = buildSteps(resolved.from, resolved.to, bucket);
        const byStep = await queryTicketStepRollups(
          tx,
          ctx,
          stepBounds(steps),
          true,
        );
        ticketSteps.set(bucket, { steps, byStep });
      }

      let aiData: {
        windows: Awaited<ReturnType<typeof queryAiWindowRollups>>;
        steps: DateStep[];
        byStep: Awaited<ReturnType<typeof queryAiStepRollups>>;
      } | null = null;
      if (aiBucket) {
        const windows = await queryAiWindowRollups(tx, ctx);
        const steps = buildSteps(resolved.from, resolved.to, aiBucket);
        const byStep = await queryAiStepRollups(
          tx,
          ctx,
          stepBounds(steps),
          true,
        );
        aiData = { windows, steps, byStep };
      }

      // Spec 0051, AC-23: Parts replaced, a total like Repairs closed
      const partsSteps = buildSteps(
        resolved.from,
        resolved.to,
        pickBucket('replaced', resolved.from, resolved.to),
      );
      const partsData = {
        windows: await queryPartsWindowRollups(tx, ctx),
        steps: partsSteps,
        byStep: await queryPartsStepRollups(
          tx,
          ctx,
          stepBounds(partsSteps),
          true,
        ),
      };

      return { ticketWindows, ticketSteps, aiData, partsData };
    });

    const numbers: AnalyticsNumberSummary[] = keys.map((key) => {
      if (key === 'ai') {
        const ai = data.aiData!;
        const cur = measureAiNumber(
          ai.windows.current ?? EMPTY_AI_ROLLUP,
          minRepairs,
        );
        const prev = measureAiNumber(
          ai.windows.previous ?? EMPTY_AI_ROLLUP,
          minRepairs,
        );
        const trend = ai.steps.map(
          (_, i) =>
            measureAiNumber(ai.byStep.get(i + 1) ?? EMPTY_AI_ROLLUP, minRepairs)
              .value,
        );
        return {
          key,
          value: cur.value,
          sample: cur.sample,
          previous: prev.value,
          previousSample: prev.sample,
          trend,
        };
      }

      if (key === 'replaced') {
        const { windows, steps, byStep } = data.partsData;
        return {
          key,
          value: windows.current.units,
          sample: windows.current.repairs,
          previous: windows.previous.units,
          previousSample: windows.previous.repairs,
          trend: steps.map((_, i) => byStep.get(i + 1)?.units ?? 0),
        };
      }

      const cur = measureTicketNumber(
        key,
        data.ticketWindows.current ?? EMPTY_TICKET_ROLLUP,
        minRepairs,
      );
      const prev = measureTicketNumber(
        key,
        data.ticketWindows.previous ?? EMPTY_TICKET_ROLLUP,
        minRepairs,
      );
      const bucket = pickBucket(key, resolved.from, resolved.to);
      const stepGroup = data.ticketSteps.get(bucket)!;
      const trend = stepGroup.steps.map(
        (_, i) =>
          measureTicketNumber(
            key,
            stepGroup.byStep.get(i + 1) ?? EMPTY_TICKET_ROLLUP,
            minRepairs,
          ).value,
      );
      return {
        key,
        value: cur.value,
        sample: cur.sample,
        previous: prev.value,
        previousSample: prev.sample,
        trend,
      };
    });

    return {
      period: resolved.range,
      minRepairs,
      numbers,
    };
  }

  async number(
    rawKey: string,
    query: AnalyticsQueryParams,
    ability: AppAbility,
    userId: string,
    now = new Date(),
  ): Promise<AnalyticsNumberDetail> {
    this.ensureAnalyticsOn();
    if (!(NUMBER_KEYS as readonly string[]).includes(rawKey)) {
      throw new NotFoundException('Unknown analytics number.');
    }
    const key = rawKey as NumberKey;
    if (key === 'ai' && !this.settings.isModuleOn('ai')) {
      throw new ModuleDisabledException('ai');
    }
    if (key === 'spend' && !canViewCosts(ability)) {
      throw new ForbiddenException({
        statusCode: 403,
        message: DENIED,
        permission: 'ticket.costs.view',
      });
    }

    const { resolved, ctx } = this.parseContext(query, ability, userId, now);
    const minRepairs = this.settings.get('analytics.min_repairs');
    const bucket = pickBucket(key, resolved.from, resolved.to);
    const currentSteps = buildSteps(resolved.from, resolved.to, bucket);
    const previousSteps = buildSteps(
      resolved.previousFrom,
      resolved.previousTo,
      bucket,
    );

    if (key === 'ai') {
      return this.readOnly(async (tx) => {
        const windows = await queryAiWindowRollups(tx, ctx);
        const curByStep = await queryAiStepRollups(
          tx,
          ctx,
          stepBounds(currentSteps),
          true,
        );
        const prevByStep = await queryAiStepRollups(
          tx,
          ctx,
          stepBounds(previousSteps),
          false,
        );
        const garageRows = await queryAiGarageRollups(tx, ctx);
        const issueTypeRows = await queryAiIssueTypeRollups(tx, ctx);
        const guides = await queryAiGuides(tx, ctx);

        const cur = measureAiNumber(
          windows.current ?? EMPTY_AI_ROLLUP,
          minRepairs,
        );
        const prev = measureAiNumber(
          windows.previous ?? EMPTY_AI_ROLLUP,
          minRepairs,
        );
        const series = buildAiSeries(
          currentSteps,
          curByStep,
          previousSteps,
          prevByStep,
          minRepairs,
        );

        const garageMap = new Map<
          string,
          {
            name: string;
            cur: typeof EMPTY_AI_ROLLUP | null;
            prev: typeof EMPTY_AI_ROLLUP | null;
          }
        >();
        for (const row of garageRows) {
          const entry = garageMap.get(row.id) ?? {
            name: row.name,
            cur: null,
            prev: null,
          };
          if (row.is_current) entry.cur = row;
          else entry.prev = row;
          garageMap.set(row.id, entry);
        }
        const garages: AnalyticsGarageRow[] = sortBreakdownRows(
          'ai',
          [...garageMap.entries()]
            .filter(([, g]) => g.cur && g.cur.shown > 0)
            .map(([id, g]) => {
              const gCur = measureAiNumber(g.cur!, minRepairs);
              const gPrev = measureAiNumber(
                g.prev ?? EMPTY_AI_ROLLUP,
                minRepairs,
              );
              return {
                id,
                name: g.name,
                value: gCur.value,
                sample: gCur.sample,
                previous: gPrev.value,
                previousSample: gPrev.sample,
              };
            }),
        );

        const issueTypes: AnalyticsIssueTypeRow[] = sortBreakdownRows(
          'ai',
          issueTypeRows.map((row) => {
            const m = measureAiNumber(row, minRepairs);
            return {
              id: row.id,
              name: row.name,
              value: m.value,
              sample: m.sample,
            };
          }),
        ).slice(0, 7);

        return {
          period: resolved.range,
          minRepairs,
          bucket,
          value: cur.value,
          sample: cur.sample,
          previous: prev.value,
          previousSample: prev.sample,
          series,
          garages,
          issueTypes,
          trucks: [],
          guides,
        };
      });
    }

    if (key === 'replaced') {
      const repeatDays = this.settings.get('tickets.repeat_repair_days');
      return this.readOnly(async (tx) => {
        const windows = await queryPartsWindowRollups(tx, ctx);
        const curByStep = await queryPartsStepRollups(
          tx,
          ctx,
          stepBounds(currentSteps),
          true,
        );
        const prevByStep = await queryPartsStepRollups(
          tx,
          ctx,
          stepBounds(previousSteps),
          false,
        );
        const garageRows = await queryPartsGarages(tx, ctx);
        const models = await queryPartsModels(tx, ctx);
        const topParts = await queryTopParts(tx, ctx, repeatDays, minRepairs);
        const lumpSumRepairs = await queryLumpSumRepairs(tx, ctx);
        const keep = await queryKeepOnHand(tx, ctx);

        const previousOf = new Map<string, PartsRollup>(
          garageRows.filter((g) => !g.is_current).map((g) => [g.id, g]),
        );
        const garages: AnalyticsGarageRow[] = sortBreakdownRows(
          key,
          garageRows
            .filter((g) => g.is_current)
            .map((g) => ({
              id: g.id,
              name: g.name,
              value: g.units,
              sample: g.repairs,
              previous: previousOf.get(g.id)?.units ?? 0,
              previousSample: previousOf.get(g.id)?.repairs ?? 0,
            })),
        );
        return {
          period: resolved.range,
          minRepairs,
          bucket,
          value: windows.current.units,
          sample: windows.current.repairs,
          previous: windows.previous.units,
          previousSample: windows.previous.repairs,
          series: buildPartsSeries(
            currentSteps,
            curByStep,
            previousSteps,
            prevByStep,
          ),
          garages,
          issueTypes: [],
          trucks: [],
          models,
          repeatDays,
          topParts,
          keepOnHand: keep.rows,
          lumpSumRepairs,
          keepOnHandLumpSumRepairs: keep.lumpSumRepairs,
        };
      });
    }

    return this.readOnly(async (tx) => {
      const windows = await queryTicketWindowRollups(tx, ctx);
      const curByStep = await queryTicketStepRollups(
        tx,
        ctx,
        stepBounds(currentSteps),
        true,
      );
      const prevByStep = await queryTicketStepRollups(
        tx,
        ctx,
        stepBounds(previousSteps),
        false,
      );
      const garageRows = await queryTicketGarageRollups(tx, ctx);
      const issueTypeRows = await queryTicketIssueTypeRollups(tx, ctx);
      const trucks = await queryTicketTrucks(tx, ctx, key);
      const modelRows =
        key === 'repeat' ? await queryTicketModelRollups(tx, ctx) : [];

      const cur = measureTicketNumber(
        key,
        windows.current ?? EMPTY_TICKET_ROLLUP,
        minRepairs,
      );
      const prev = measureTicketNumber(
        key,
        windows.previous ?? EMPTY_TICKET_ROLLUP,
        minRepairs,
      );
      const series = buildTicketSeries(
        key,
        currentSteps,
        curByStep,
        previousSteps,
        prevByStep,
        minRepairs,
        ctx.showOutsideCosts,
      );

      const garageMap = new Map<
        string,
        { name: string; cur: TicketRollup | null; prev: TicketRollup | null }
      >();
      for (const row of garageRows) {
        const entry = garageMap.get(row.id) ?? {
          name: row.name,
          cur: null,
          prev: null,
        };
        if (row.is_current) entry.cur = row;
        else entry.prev = row;
        garageMap.set(row.id, entry);
      }
      const garages: AnalyticsGarageRow[] = sortBreakdownRows(
        key,
        [...garageMap.entries()]
          .filter(([, g]) => g.cur && g.cur.tickets > 0)
          .map(([id, g]) => {
            const gCur = measureTicketNumber(key, g.cur!, minRepairs);
            const gPrev = measureTicketNumber(
              key,
              g.prev ?? EMPTY_TICKET_ROLLUP,
              minRepairs,
            );
            return {
              id,
              name: g.name,
              value: gCur.value,
              sample: gCur.sample,
              previous: gPrev.value,
              previousSample: gPrev.sample,
            };
          }),
      );

      const issueTypes: AnalyticsIssueTypeRow[] = sortBreakdownRows(
        key,
        issueTypeRows.map((row) => {
          const m = measureTicketNumber(key, row, minRepairs);
          return {
            id: row.id,
            name: row.name,
            value: m.value,
            sample: m.sample,
          };
        }),
      ).slice(0, 7);

      // Spec 0051, AC-20 and AC-32: By truck model, worst first, too few last, top 7
      const models: AnalyticsModelRow[] = sortBreakdownRows(
        key,
        modelRows.map((row) => {
          const m = measureTicketNumber(key, row, minRepairs);
          return {
            key: row.key,
            name: row.label,
            label: row.label,
            trucks: row.trucks,
            value: m.value,
            sample: m.sample,
            count: row.repeatTickets,
          };
        }),
      )
        .slice(0, 7)
        .map((row) => ({
          key: row.key,
          label: row.label,
          trucks: row.trucks,
          value: row.value,
          sample: row.sample,
          count: row.count,
        }));

      return {
        period: resolved.range,
        minRepairs,
        bucket,
        value: cur.value,
        sample: cur.sample,
        previous: prev.value,
        previousSample: prev.sample,
        series,
        garages,
        issueTypes,
        trucks,
        ...(key === 'repeat' ? { models } : {}),
        ...(key === 'first'
          ? { repeatDays: this.settings.get('tickets.repeat_repair_days') }
          : {}),
      };
    });
  }

  private ensureAnalyticsOn() {
    if (!this.settings.isModuleOn('analytics')) {
      throw new ModuleDisabledException('analytics');
    }
  }

  private parseContext(
    query: AnalyticsQueryParams,
    ability: AppAbility,
    userId: string,
    now: Date,
  ): {
    resolved: ReturnType<typeof resolveAnalyticsPeriod>;
    ctx: FactsContext;
  } {
    const garageId = parseOptionalUuid(query.garageId, 'garageId');
    const categoryId = parseOptionalUuid(query.categoryId, 'categoryId');
    const period = parseOptionalString(query.period, 'BAD_PERIOD', 'period');
    const from = parseOptionalString(query.from, 'BAD_PERIOD', 'from');
    const to = parseOptionalString(query.to, 'BAD_PERIOD', 'to');
    const resolved = resolveAnalyticsPeriod(period, from, to, now);
    const showCosts = canViewCosts(ability);
    const showOutsideCosts = holdsAll(ability, [
      'ticket.costs.view',
      'ticket.outsource.costs',
    ]);
    const modelKey = parseOptionalString(query.model, 'BAD_FILTER', 'model');
    return {
      resolved,
      ctx: {
        from: resolved.from,
        to: resolved.to,
        previousFrom: resolved.previousFrom,
        previousTo: resolved.previousTo,
        garageId,
        categoryId,
        modelKey: modelKey?.toLowerCase(),
        dueSoonHours: this.settings.get('tickets.due_soon_hours'),
        now,
        showCosts,
        showOutsideCosts,
        scope: scopeSql(ability, userId),
      },
    };
  }

  private readOnly<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return fn(tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
