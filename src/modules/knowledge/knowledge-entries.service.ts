import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { subject } from '@casl/ability';
import { KnowledgeEntryStatus, Prisma } from '@prisma/client';
import { matchesModel, truckKey } from './knowledge-applies';
import {
  activeOnly,
  compareRows,
  loadRowFacts,
  rowView,
} from './knowledge-rows';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';
import { FindEntriesQueryDto } from './dto/find-entries-query.dto';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { limitedTicketRows } from '../vrms/ticket-access';
import { editsKnowledge, seesPartCosts } from './knowledge-actor';
import { CONTENT_INCLUDE, contentFromEntry } from './knowledge-content';
import { openChangeGroups } from './knowledge-ticket-changes';
import { loadUsualUnitCosts } from './knowledge-part-costs';
import { loadUsage } from './knowledge-usage';
import { loadDetailSignals } from './knowledge-detail';
import {
  customRangeError,
  resolveRange,
  type Period,
} from './knowledge-headline';
import { describeContent } from './knowledge-describe';
import {
  EntryStats,
  loadRepeatVehicles,
  loadStats,
  searchEntryIds,
} from './knowledge-stats';
import { ENTRIES_PAGE_SIZE } from './knowledge.tuning';

const toNumber = (value: Prisma.Decimal | null) =>
  value == null ? null : Number(value);

/** typicalCost leaves the response for anyone who is not an editor. */
function statsFor(stats: EntryStats, editor: boolean) {
  return {
    seenCount: stats.seenCount,
    lastSeenAt: stats.lastSeenAt,
    typicalHours: stats.typicalHours,
    hoursSamples: stats.hoursSamples,
    typicalDays: stats.typicalDays,
    ...(editor ? { typicalCost: stats.typicalCost } : {}),
  };
}

@Injectable()
export class KnowledgeEntriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  private minSamples() {
    return this.settings.get('knowledge.min_samples');
  }

  /**
   * GET /vrms/knowledge/entries (spec 0044, AC-6 to AC-8): the library. Everything is worked out
   * over the whole library, which is a few hundred guides at most.
   */
  async list(query: FindEntriesQueryDto, ability: AppAbility) {
    const editor = editsKnowledge(ability);
    const status = !editor
      ? 'ACTIVE'
      : query.view === 'drafts'
        ? 'DRAFT'
        : query.view === 'inactive'
          ? 'INACTIVE'
          : (query.status ?? 'ACTIVE');

    const q = query.q?.trim();
    const matchedIds = q ? await searchEntryIds(this.prisma, q) : null;

    const [all, models] = await Promise.all([
      loadRowFacts(
        this.prisma,
        this.settings,
        editor ? {} : activeOnly,
        editor,
      ),
      this.fleetModels(),
    ]);
    const inView = all.filter(
      (r) =>
        (status === 'ALL' || r.entry.status === status) &&
        (query.view !== 'needs-review' || r.review.length > 0),
    );
    const ofModel = inView.filter(
      (r) => !query.model || matchesModel(r.applies, query.model),
    );
    const rows = ofModel.filter(
      (r) =>
        (!query.categoryId || r.entry.category.id === query.categoryId) &&
        (!matchedIds || matchedIds.includes(r.entry.id)),
    );
    rows.sort(compareRows(query.sort ?? 'used'));

    // The rail counts by system under the view and model filters, never q or the system
    const categoryCounts: Record<string, number> = {};
    for (const r of ofModel) {
      const id = r.entry.category.id;
      categoryCounts[id] = (categoryCounts[id] ?? 0) + 1;
    }

    const page = query.page ?? 1;
    return {
      data: rows
        .slice((page - 1) * ENTRIES_PAGE_SIZE, page * ENTRIES_PAGE_SIZE)
        .map((r) => ({
          ...rowView(r, editor),
          highlight: null,
        })),
      total: rows.length,
      // Tells an empty library apart from a search with no match (AC-11)
      libraryTotal: all.length,
      categoryCounts,
      ...(editor
        ? {
            viewCounts: {
              needsReview: all.filter((r) => r.review.length > 0).length,
              drafts: all.filter((r) => r.entry.status === 'DRAFT').length,
              inactive: all.filter((r) => r.entry.status === 'INACTIVE').length,
            },
          }
        : {}),
      truckModels: models.map((m) => ({
        ...m,
        count: inView.filter((r) => matchesModel(r.applies, m.key)).length,
      })),
    };
  }

  /** Every make and model in the fleet, retired trucks left out (AC-6). */
  private async fleetModels() {
    const trucks = await this.prisma.vehicle.findMany({
      where: { isActive: true, deletedAt: null },
      select: { make: true, model: true },
      orderBy: [{ make: 'asc' }, { model: 'asc' }],
    });
    const models = new Map(
      trucks.map((t) => [
        truckKey(t),
        {
          key: truckKey(t),
          make: t.make?.trim() ?? '',
          model: t.model.trim(),
          label: [t.make?.trim(), t.model.trim()].filter(Boolean).join(' '),
        },
      ]),
    );
    return [...models.values()];
  }

  /**
   * GET /vrms/knowledge/entries/options: every Active entry for the repair form picker and the
   * ticket's link Combobox, most seen first (AC-24, AC-27).
   */
  async options(ability: AppAbility) {
    const editor = editsKnowledge(ability);
    const entries = await this.prisma.knowledgeEntry.findMany({
      where: { status: KnowledgeEntryStatus.ACTIVE },
      include: { category: { select: { name: true } } },
    });
    const stats = await loadStats(
      this.prisma,
      entries.map((e) => e.id),
      this.minSamples(),
      this.settings.get('timelog.entered_gap_flag_percent'),
    );
    return entries
      .map((e) => ({ entry: e, stats: stats.get(e.id)! }))
      .sort(
        (a, b) =>
          b.stats.seenCount - a.stats.seenCount ||
          a.entry.name.localeCompare(b.entry.name, undefined, {
            sensitivity: 'base',
          }),
      )
      .map(({ entry, stats: s }) => ({
        id: entry.id,
        name: entry.name,
        categoryId: entry.categoryId,
        categoryName: entry.category.name,
        symptoms: entry.symptoms,
        suggestedPriority: entry.suggestedPriority,
        descriptionTemplate: entry.descriptionTemplate,
        estimatedHours: toNumber(entry.estimatedHours),
        seenCount: s.seenCount,
        typicalHours: s.typicalHours,
        ...(editor ? { typicalCost: s.typicalCost } : {}),
      }));
  }

  /** GET /vrms/knowledge/entries/:id. A mechanic gets 404 for anything not ACTIVE (AC-16). */
  async findOne(id: string, ability: AppAbility, period: Period = '12m') {
    const editor = editsKnowledge(ability);
    const entry = await this.prisma.knowledgeEntry.findUnique({
      where: { id },
      include: {
        ...CONTENT_INCLUDE,
        category: { select: { id: true, name: true, isActive: true } },
        draft: {
          select: {
            baseVersion: true,
            authorId: true,
            updatedByName: true,
            updatedByEmail: true,
            updatedAt: true,
          },
        },
        versions: {
          orderBy: { number: 'desc' },
          take: 1,
          select: { publishedAt: true, publishedByName: true },
        },
      },
    });
    // knowledge.view reads Active entries only; anything else is a 404, never a 403 (AC-13)
    if (!entry || !ability.can('read', subject('KnowledgeEntry', entry))) {
      throw new NotFoundException("This guide isn't available.");
    }

    const costs = seesPartCosts(ability);
    const described = await describeContent(
      this.prisma,
      contentFromEntry(entry),
      { costs, retiredPins: editor },
    );
    // AC-23: the usual unit cost shows to whoever sees part costs
    const usual = costs
      ? await loadUsualUnitCosts(
          this.prisma,
          described.parts.map((p) => ({
            id: p.id,
            estimatedUnitCost: p.estimatedUnitCost ?? null,
          })),
          this.minSamples(),
        )
      : null;
    const content = {
      ...described,
      parts: described.parts.map((p) => ({
        ...p,
        ...(usual ? { usualUnitCost: usual.get(p.id) ?? null } : {}),
      })),
    };

    const [stats, repeatVehicles, recentTickets, signals] = await Promise.all([
      loadStats(
        this.prisma,
        [id],
        this.minSamples(),
        this.settings.get('timelog.entered_gap_flag_percent'),
      ),
      loadRepeatVehicles(this.prisma, id, {
        threshold: this.settings.get('knowledge.repeat_threshold'),
        windowDays: this.settings.get('knowledge.repeat_window_days'),
      }),
      editor ? this.recentTickets(id, ability) : Promise.resolve(null),
      loadDetailSignals(this.prisma, this.settings, id, editor, period),
    ]);
    const s = stats.get(id)!;

    return {
      id: entry.id,
      name: entry.name,
      category: entry.category,
      status: entry.status,
      symptoms: entry.symptoms,
      descriptionTemplate: entry.descriptionTemplate,
      suggestedPriority: entry.suggestedPriority,
      estimatedHours: toNumber(entry.estimatedHours),
      safetyNotes: entry.safetyNotes,
      steps: content.steps,
      parts: content.parts,
      // Spec 0044
      component: content.component,
      appliesTo: content.appliesTo,
      version: entry.version,
      publishedAt: entry.versions[0]?.publishedAt ?? null,
      // The guide page header: "v4, published Oct 14, 2026 by <name>"
      publishedByName: entry.versions[0]?.publishedByName ?? null,
      reviewBy: entry.reviewBy,
      lastReviewedAt: entry.lastReviewedAt,
      ...(editor ? { draft: entry.draft } : {}),
      stats: {
        ...statsFor(s, editor),
        estimatedHours: toNumber(entry.estimatedHours),
      },
      repeatVehicles,
      // Spec 0044: the headline, the open Unsafe flag, and (editors) Needs review
      ...signals,
      ...(recentTickets ? { recentTickets } : {}),
      createdByEmail: entry.createdByEmail,
      updatedByEmail: entry.updatedByEmail,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  }

  /** GET /vrms/knowledge/entries/:id/usage (AC-17). */
  async usage(
    id: string,
    period: Period,
    custom?: { from?: string; to?: string },
  ) {
    const bad = customRangeError(custom?.from, custom?.to);
    if (bad) throw new BadRequestException(bad);
    const exists = await this.prisma.knowledgeEntry.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!exists) throw new NotFoundException("This guide isn't available.");
    const [usage, groups] = await Promise.all([
      loadUsage(
        this.prisma,
        id,
        period,
        this.settings.get('knowledge.rate_min_uses'),
        resolveRange(period, custom),
        this.settings.get('knowledge.repeat_window_days'),
      ),
      openChangeGroups(this.prisma, [id], 0),
    ]);
    const need = this.settings.get('knowledge.reason_repeat_count');
    return {
      ...usage,
      // AC-29: every group, with whether it reached Review and whether someone decided it
      ticketChanges: groups.all
        .map((g) => ({
          ...g,
          decided: groups.decided.has(`${g.entryId}|${g.kind}|${g.textKey}`),
          inReview: g.tickets >= need,
        }))
        .sort((a, b) => b.tickets - a.tickets),
    };
  }

  /**
   * The last 5 tickets with an issue linked to this entry (AC-15). Spec 0046, AC-24: a limited
   * caller sees only tickets they may read.
   */
  private async recentTickets(entryId: string, ability: AppAbility) {
    const readable = limitedTicketRows(ability);
    if (!readable) return [];
    const tickets = await this.prisma.repairTicket.findMany({
      where: {
        AND: [readable, { issues: { some: { knowledgeEntryId: entryId } } }],
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: {
        id: true,
        repairNumber: true,
        repairStatus: true,
        createdAt: true,
        vehicle: { select: { plateNumber: true, make: true, model: true } },
        garage: { select: { name: true } },
      },
    });
    return tickets.map((t) => ({
      id: t.id,
      repairNumber: t.repairNumber,
      status: t.repairStatus,
      plate: t.vehicle.plateNumber,
      make: t.vehicle.make,
      model: t.vehicle.model,
      garage: t.garage.name,
      createdAt: t.createdAt,
    }));
  }
}
