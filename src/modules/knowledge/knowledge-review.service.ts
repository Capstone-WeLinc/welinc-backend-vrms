import {
  ConflictException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { FeedbackKind, FixFeedbackReason } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { SettingsService } from '../../settings/settings.service';
import { PrismaService } from '../../shared/prisma.service';
import { actorFields } from '../vrms/audit-events';
import { assertPublishes, JwtUser } from './knowledge-actor';
import {
  changeRows,
  loadedAt,
  notFound,
  staleConflict,
} from './knowledge-changes';
import {
  contentFromEntry,
  CONTENT_INCLUDE,
  EntryContent,
} from './knowledge-content';
import { addMonths } from './knowledge-publish';
import { loadNeedsReview, reviewRules } from './knowledge-needs-review';
import {
  KnowledgeReviewRegistry,
  page,
  ReviewRow,
  ReviewSource,
  sortRows,
} from './knowledge-review';
import {
  applyChange,
  ChangeKind,
  openChangeGroups,
} from './knowledge-ticket-changes';
import { KnowledgeSuggestionsService } from './knowledge-suggestions.service';
import { DecideChangeDto, MarkReviewedDto } from './dto/review.dto';

const PHRASE: Record<string, string> = {
  REVIEW_DATE: 'review date passed',
  OFTEN_SKIPPED: 'often skipped',
};

@Injectable()
export class KnowledgeReviewService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly registry: KnowledgeReviewRegistry,
    private readonly suggestions: KnowledgeSuggestionsService,
  ) {}

  onModuleInit() {
    for (const source of this.builtIn()) this.registry.register(source);
  }

  private builtIn(): ReviewSource[] {
    return [
      {
        type: 'NEEDS_REVIEW',
        label: 'Needs review',
        inCount: true,
        rows: () => this.needsReviewRows(),
      },
      {
        type: 'FROM_MECHANICS',
        label: 'From mechanics',
        inCount: true,
        rows: (ability) => this.mechanicRows(ability),
        count: () =>
          this.prisma.knowledgeSuggestion.count({ where: { status: 'OPEN' } }),
      },
      {
        type: 'TICKET_CHANGES',
        label: 'Ticket changes',
        inCount: true,
        rows: () => this.ticketChangeRows(),
      },
      {
        type: 'RECURRING',
        label: 'Recurring problems',
        inCount: false,
        rows: (ability) => this.recurringRows(ability),
      },
    ];
  }

  // ── Sources ────────────────────────────────────────────────────────────

  private async needsReviewRows(): Promise<ReviewRow[]> {
    const entries = await this.prisma.knowledgeEntry.findMany({
      where: { version: { not: null }, status: 'ACTIVE' },
      select: { id: true, name: true },
    });
    const reasons = await loadNeedsReview(
      this.prisma,
      entries.map((e) => e.id),
      reviewRules(this.settings),
    );
    const flags = await this.prisma.knowledgeFeedback.findMany({
      where: {
        handledAt: null,
        kind: FeedbackKind.FLAG,
        reason: FixFeedbackReason.UNSAFE,
      },
      select: {
        id: true,
        entryId: true,
        note: true,
        createdAt: true,
        createdByName: true,
      },
    });
    const out: ReviewRow[] = [];
    for (const e of entries) {
      const list = reasons.get(e.id) ?? [];
      if (list.length === 0) continue;
      const first = list[0];
      out.push({
        type: 'NEEDS_REVIEW',
        key: e.id,
        entryId: e.id,
        title: e.name,
        reason:
          list.length > 1
            ? `${first.text} and ${list.length - 1} more`
            : first.text,
        count: first.count,
        since: new Date(Math.min(...list.map((r) => r.since.getTime()))),
        unsafe: list.some((r) => r.code === 'UNSAFE'),
        payload: {
          reasons: list,
          unsafeFlags: flags.filter((f) => f.entryId === e.id),
        },
      });
    }
    return out;
  }

  private async mechanicRows(ability?: AppAbility): Promise<ReviewRow[]> {
    const open = await this.suggestions.openSuggestions(ability);
    return open.map((s) => ({
      type: 'FROM_MECHANICS',
      key: s.id,
      entryId: s.entry?.id ?? null,
      title: s.entry?.name ?? 'New guide suggested',
      reason: s.body.length > 120 ? `${s.body.slice(0, 117)}...` : s.body,
      count: 1,
      since: s.createdAt,
      unsafe: false,
      payload: s,
    }));
  }

  private async ticketChangeRows(): Promise<ReviewRow[]> {
    const { open } = await openChangeGroups(
      this.prisma,
      null,
      this.settings.get('knowledge.reason_repeat_count'),
    );
    const names = new Map(
      (
        await this.prisma.knowledgeEntry.findMany({
          where: { id: { in: [...new Set(open.map((g) => g.entryId))] } },
          select: { id: true, name: true, version: true },
        })
      )
        .filter((e) => e.version !== null)
        .map((e) => [e.id, e.name]),
    );
    return open
      .filter((g) => names.has(g.entryId))
      .map((g) => ({
        type: 'TICKET_CHANGES',
        key: `${g.entryId}|${g.kind}|${g.textKey}`,
        entryId: g.entryId,
        title: names.get(g.entryId)!,
        reason:
          g.kind === 'ADDED'
            ? `Added on ${g.tickets} tickets: ${g.label}`
            : `Reworded on ${g.tickets} tickets: '${g.label}'${g.was ? ` (was '${g.was}')` : ''}`,
        count: g.tickets,
        since: g.lastAt,
        unsafe: false,
        payload: g,
      }));
  }

  private async recurringRows(ability?: AppAbility): Promise<ReviewRow[]> {
    const { groups } = await this.suggestions.list(ability);
    return groups.map((g) => ({
      type: 'RECURRING',
      key: g.issueIds[0],
      entryId: null,
      title: g.issues[0]?.description ?? 'Recurring problem',
      reason: `${g.size} similar issues without a guide`,
      count: g.size,
      since: g.issues.reduce(
        (min, i) => (i.createdAt < min ? i.createdAt : min),
        g.issues[0]?.createdAt ?? new Date(),
      ),
      unsafe: false,
      payload: g,
    }));
  }

  // ── Routes ─────────────────────────────────────────────────────────────

  /** GET /vrms/knowledge/review?type=&page= */
  async list(
    type: string | undefined,
    pageNumber: number,
    ability: AppAbility,
  ) {
    const sources = this.registry.all();
    const wanted =
      type && type !== 'ALL'
        ? type === 'NEEDS_REVIEW_ALL'
          ? sources
          : sources.filter((s) => s.type === type)
        : // "All" leaves Recurring problems out, as the count does (AC-30)
          sources.filter((s) => s.inCount);
    const rows = sortRows(
      (await Promise.all(wanted.map((s) => s.rows(ability)))).flat(),
    );
    return {
      total: rows.length,
      page: Math.max(pageNumber, 1),
      types: sources.map((s) => ({ type: s.type, label: s.label })),
      rows: page(rows, pageNumber),
    };
  }

  /** GET /vrms/knowledge/review/count: every source that counts, Recurring problems left out. */
  async count() {
    const counts = await Promise.all(
      this.registry
        .all()
        .filter((s) => s.inCount)
        .map(async (s) => (s.count ? s.count() : (await s.rows()).length)),
    );
    return { count: counts.reduce((a, b) => a + b, 0) };
  }

  /**
   * POST entries/:id/reviewed (AC-28): clears the warnings only. It never touches an Unsafe
   * flag, a mechanic's suggestion or a ticket change group, and writes no new version.
   */
  async markReviewed(
    id: string,
    dto: MarkReviewedDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    assertPublishes(ability);
    const now = new Date();
    const who = actorFields(user);
    const reviewMonths = this.settings.get('knowledge.review_months');
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM knowledge_entries WHERE id = ${id}::uuid FOR UPDATE`;
      const entry = await tx.knowledgeEntry.findUnique({
        where: { id },
        select: { id: true, name: true, version: true, updatedAt: true },
      });
      if (!entry || entry.version === null) throw notFound('guide');
      const stale = await tx.knowledgeEntry.count({
        where: { id, updatedAt: loadedAt(dto.lastUpdatedAt) },
      });
      if (!stale) {
        throw staleConflict(
          'This guide has been updated by another user. Please reload.',
        );
      }
      const before = (
        await loadNeedsReview(tx, [id], reviewRules(this.settings), now)
      ).get(id);
      const cleared = (before ?? []).filter((r) => r.code !== 'UNSAFE');
      const { count } = await tx.knowledgeFeedback.updateMany({
        where: {
          entryId: id,
          handledAt: null,
          NOT: { kind: FeedbackKind.FLAG, reason: FixFeedbackReason.UNSAFE },
        },
        data: {
          handledAt: now,
          handledById: user.sub,
          handledByName: who.actorName,
          handledNote: `Reviewed on ${new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Manila', day: 'numeric', month: 'short' }).format(now)}`,
        },
      });
      const reviewBy = addMonths(now, reviewMonths);
      const updated = await tx.knowledgeEntry.update({
        where: { id },
        data: { reviewBy, lastReviewedAt: now },
        select: { updatedAt: true },
      });
      await tx.knowledgeEntryChange.createMany({
        data: changeRows(user, 'ENTRY_REVIEWED', { entryId: id }, [
          {
            field: 'reviewBy',
            before: null,
            after: reviewBy.toISOString().slice(0, 10),
          },
        ]),
      });
      const [suggestedChanges, unsafeFlags, groups] = await Promise.all([
        tx.knowledgeSuggestion.count({
          where: { entryId: id, status: 'OPEN' },
        }),
        tx.knowledgeFeedback.count({
          where: {
            entryId: id,
            handledAt: null,
            kind: FeedbackKind.FLAG,
            reason: FixFeedbackReason.UNSAFE,
          },
        }),
        openChangeGroups(
          tx,
          [id],
          this.settings.get('knowledge.reason_repeat_count'),
        ),
      ]);
      return {
        reviewBy,
        lastReviewedAt: now,
        updatedAt: updated.updatedAt,
        cleared: {
          reasons: cleared.map((r) => PHRASE[r.code] ?? r.text),
          feedbackRows: count,
        },
        stillWaiting: {
          unsafeFlags,
          suggestedChanges,
          ticketChanges: groups.open.length,
        },
      };
    });
  }

  /** POST /ticket-changes/decide (AC-29). ADDED_TO_DRAFT opens the draft with the step in it. */
  async decide(dto: DecideChangeDto, user: JwtUser) {
    const kind: ChangeKind = dto.kind;
    const { all, decided } = await openChangeGroups(
      this.prisma,
      [dto.entryId],
      0,
    );
    const group = all.find((g) => g.kind === kind && g.textKey === dto.textKey);
    if (!group)
      throw new NotFoundException('That change is no longer on any ticket.');
    if (decided.has(`${dto.entryId}|${kind}|${dto.textKey}`)) {
      throw new ConflictException('Someone already decided this change.');
    }
    const who = actorFields(user);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM knowledge_entries WHERE id = ${dto.entryId}::uuid FOR UPDATE`;
      const entry = await tx.knowledgeEntry.findUnique({
        where: { id: dto.entryId },
        include: { ...CONTENT_INCLUDE, draft: true },
      });
      if (!entry || entry.version === null) throw notFound('guide');
      let draft: { baseVersion: number; highlightStep: number | null } | null =
        null;
      let appendedFallback = false;
      if (dto.decision === 'ADDED_TO_DRAFT') {
        const base: EntryContent = entry.draft
          ? (entry.draft.content as unknown as EntryContent)
          : contentFromEntry(entry);
        const applied = applyChange(base.steps, group);
        appendedFallback = applied.appendedFallback;
        const data = {
          content: { ...base, steps: applied.steps } as object,
          baseVersion: entry.version,
          highlightStep: applied.index,
          updatedByName: who.actorName,
          updatedByEmail: user.email,
        };
        const saved = await tx.knowledgeEntryDraft.upsert({
          where: { entryId: dto.entryId },
          create: { entryId: dto.entryId, authorId: user.sub, ...data },
          update: data,
        });
        draft = {
          baseVersion: saved.baseVersion,
          highlightStep: saved.highlightStep,
        };
      }
      const row = await tx.knowledgeTicketChangeDecision.create({
        data: {
          entryId: dto.entryId,
          textKey: dto.textKey,
          kind,
          label: group.label.slice(0, 400),
          decision: dto.decision,
          decidedByName: who.actorName,
          decidedByEmail: user.email,
        },
      });
      return { decision: row.decision, draft, appendedFallback };
    });
  }
}
