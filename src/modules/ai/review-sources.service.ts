import { Injectable, OnModuleInit } from '@nestjs/common';
import { SettingsService } from '../../settings/settings.service';
import { PrismaService } from '../../shared/prisma.service';
import {
  KnowledgeReviewRegistry,
  type ReviewRow,
} from '../knowledge/knowledge-review';

/**
 * Spec 0042's two To review types (spec 0044 AC-28): open AI flags, one row per suggestion with
 * Unsafe first (AC-27), and AI drafts nobody has published yet (AC-20). Both are empty while the
 * AI module is off. No costs go into a payload: To review is not gated on ticket.costs.view.
 */
@Injectable()
export class AiReviewSources implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly registry: KnowledgeReviewRegistry,
  ) {}

  onModuleInit() {
    this.registry.register({
      type: 'AI_FLAGS',
      label: 'AI flags',
      inCount: true,
      rows: () => this.flagRows(),
    });
    this.registry.register({
      type: 'AI_DRAFTS',
      label: 'AI drafts',
      inCount: true,
      rows: () => this.draftRows(),
    });
  }

  async flagRows(): Promise<ReviewRow[]> {
    if (!this.settings.isModuleOn('ai')) return [];
    const suggestions = await this.prisma.aiIssueSuggestion.findMany({
      where: { flags: { some: { status: 'OPEN' } } },
      select: {
        id: true,
        kind: true,
        notes: true,
        guess: true,
        knowledgeEntryId: true,
        knowledgeEntry: { select: { name: true } },
        repairIssue: { select: { id: true, description: true } },
        repairTicket: { select: { id: true, repairNumber: true } },
        flags: {
          where: { status: 'OPEN' },
          orderBy: { createdAt: 'asc' },
          select: {
            reason: true,
            note: true,
            userName: true,
            createdAt: true,
          },
        },
      },
    });
    return suggestions.map((s) => ({
      type: 'AI_FLAGS',
      key: s.id,
      entryId: s.knowledgeEntryId,
      title: s.knowledgeEntry?.name ?? s.repairIssue.description,
      reason: `Flagged on ${s.repairTicket.repairNumber}`,
      count: s.flags.length,
      since: s.flags[0].createdAt,
      unsafe: s.flags.some((f) => f.reason === 'UNSAFE'),
      payload: {
        suggestionId: s.id,
        ticketId: s.repairTicket.id,
        repairNumber: s.repairTicket.repairNumber,
        issueId: s.repairIssue.id,
        issueText: s.repairIssue.description,
        kind: s.kind,
        notes: s.notes,
        guess: withoutCosts(s.guess),
        flags: s.flags,
      },
    }));
  }

  async draftRows(): Promise<ReviewRow[]> {
    if (!this.settings.isModuleOn('ai')) return [];
    const drafts = await this.prisma.aiDraft.findMany({
      where: { entry: { version: null, status: 'DRAFT' } },
      select: {
        knowledgeEntryId: true,
        sourceIssueIds: true,
        totalWithNotes: true,
        createdAt: true,
        entry: { select: { name: true } },
      },
    });
    return drafts.map((d) => ({
      type: 'AI_DRAFTS',
      key: d.knowledgeEntryId,
      entryId: d.knowledgeEntryId,
      title: d.entry.name,
      reason: `Drafted with AI from ${d.sourceIssueIds.length} ${d.sourceIssueIds.length === 1 ? 'issue' : 'issues'}`,
      count: d.sourceIssueIds.length,
      since: d.createdAt,
      unsafe: false,
      payload: {
        entryId: d.knowledgeEntryId,
        usedIssueIds: d.sourceIssueIds,
        totalWithNotes: d.totalWithNotes,
      },
    }));
  }
}

function withoutCosts(guess: unknown) {
  if (!guess || typeof guess !== 'object') return null;
  const g = guess as { parts?: unknown };
  return {
    ...g,
    parts: Array.isArray(g.parts)
      ? g.parts.map((p) => ({ ...(p as object), estCostPhp: null }))
      : [],
  };
}
