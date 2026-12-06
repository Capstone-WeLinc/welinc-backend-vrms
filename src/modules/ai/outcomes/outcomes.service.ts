import { BadRequestException, Injectable } from '@nestjs/common';
import { SettingsService } from '../../../settings/settings.service';
import { ModuleDisabledException } from '../../../settings/module-disabled';
import { PrismaService } from '../../../shared/prisma.service';
import type { OutcomesQueryDto } from '../dto/outcomes-query.dto';

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 90;
const TOP_FIXES = 10;

/** The rate as a whole percent, or null when there is nothing to divide by. */
export function rate(part: number, whole: number): number | null {
  return whole ? Math.round((part / whole) * 100) : null;
}

/**
 * The AI tab's numbers (spec 0042, AC-26), worked out from the suggestion rows, never from counters
 * or spec 0044's offers. Shown: a Known fix suggestion by meaning with `shown_at` in the period.
 * Used: a shown one with `accepted_at`. Linked suggestions are never counted.
 */
@Injectable()
export class OutcomesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  async outcomes(query: OutcomesQueryDto, now = new Date()) {
    // The route key is analytics.view, so the AI switch is checked here
    if (!this.settings.isModuleOn('ai'))
      throw new ModuleDisabledException('ai');
    const to = query.to ? new Date(query.to) : now;
    const from = query.from
      ? new Date(query.from)
      : new Date(to.getTime() - DEFAULT_DAYS * DAY_MS);
    if (from > to) throw new BadRequestException('from is after to');

    // The call log only reaches back ai.usage_log_days
    const logFrom = new Date(
      now.getTime() - this.settings.get('ai.usage_log_days') * DAY_MS,
    );
    const callsFrom = from > logFrom ? from : logFrom;
    const shownWhere = {
      kind: 'KNOWN_FIX' as const,
      matchBy: 'MEANING' as const,
      shownAt: { gte: from, lte: to },
    };

    const [
      shown,
      used,
      repeats,
      calls,
      failures,
      latency,
      byFeature,
      flags,
      top,
    ] = await Promise.all([
      this.prisma.aiIssueSuggestion.count({ where: shownWhere }),
      this.prisma.aiIssueSuggestion.count({
        where: { ...shownWhere, acceptedAt: { not: null } },
      }),
      this.prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*)::bigint AS n FROM ai_issue_suggestions s
          WHERE s.kind = 'KNOWN_FIX' AND s.match_by = 'MEANING'
            AND s.shown_at BETWEEN ${from} AND ${to} AND s.accepted_at IS NOT NULL
            AND EXISTS (SELECT 1 FROM repair_issues r WHERE r.repeat_of_issue_id = s.repair_issue_id)`,
      this.prisma.aiCall.count({
        where: { createdAt: { gte: callsFrom, lte: to } },
      }),
      this.prisma.aiCall.count({
        where: {
          createdAt: { gte: callsFrom, lte: to },
          result: { in: ['FAILED', 'RATE_LIMITED'] },
        },
      }),
      this.prisma.aiCall.aggregate({
        where: {
          createdAt: { gte: callsFrom, lte: to },
          result: 'OK',
        },
        _avg: { latencyMs: true },
      }),
      this.prisma.aiCall.groupBy({
        by: ['feature'],
        where: { createdAt: { gte: callsFrom, lte: to } },
        _count: { _all: true },
      }),
      this.prisma.aiFlag.groupBy({
        by: ['reason'],
        where: { createdAt: { gte: from, lte: to } },
        _count: { _all: true },
      }),
      this.prisma.$queryRaw<
        { entryId: string; name: string; shown: bigint; used: bigint }[]
      >`
          SELECT k.id::text AS "entryId", k.name,
                 count(*)::bigint AS shown,
                 count(s.accepted_at)::bigint AS used
          FROM ai_issue_suggestions s
          JOIN knowledge_entries k ON k.id = s.knowledge_entry_id
          WHERE s.kind = 'KNOWN_FIX' AND s.match_by = 'MEANING'
            AND s.shown_at BETWEEN ${from} AND ${to}
          GROUP BY k.id, k.name
          ORDER BY count(*) DESC, k.name
          LIMIT ${TOP_FIXES}`,
    ]);

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      headline: { usedRate: rate(used, shown), shown, used },
      details: {
        repeatAfterUseRate: rate(Number(repeats[0]?.n ?? 0), used),
        calls: {
          total: calls,
          failures,
          averageMs: Math.round(latency._avg.latencyMs ?? 0),
          byFeature: Object.fromEntries(
            byFeature.map((f) => [f.feature, f._count._all]),
          ),
          // Shorter than the period when the log is kept for fewer days
          from: callsFrom.toISOString(),
          coversPeriod: callsFrom.getTime() === from.getTime(),
        },
        flagsByReason: Object.fromEntries(
          flags.map((f) => [f.reason, f._count._all]),
        ),
        topFixes: top.map((t) => ({
          entryId: t.entryId,
          name: t.name,
          shown: Number(t.shown),
          used: Number(t.used),
        })),
      },
    };
  }
}
