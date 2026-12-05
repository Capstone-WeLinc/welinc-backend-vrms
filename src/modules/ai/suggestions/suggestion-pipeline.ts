import { Injectable } from '@nestjs/common';
import { type AiTrigger, Prisma } from '@prisma/client';
import { SettingsService } from '../../../settings/settings.service';
import { PrismaService } from '../../../shared/prisma.service';
import { withoutSystemPrefix } from '../../knowledge/knowledge-grouping';
import { AiGateway, AiPausedError } from '../ai-gateway.service';
import { AiProviderError } from '../ai-provider';
import { EmbeddingService, selectStale } from '../embedding.service';
import {
  buildSuggestionPrompt,
  IssueAnswer,
  PromptInput,
  PromptIssue,
  SUGGESTION_SCHEMA,
  validateSuggestions,
} from './suggestion-prompt';
import { inputHash } from './suggestion-rules';

const SIMILAR_LIMIT = 5;
const HISTORY_LIMIT = 5;

export type PipelineTicket = {
  id: string;
  vehicleId: string;
  vehicle: { plateNumber: string; model: string };
};

export type PipelineIssue = {
  id: string;
  description: string;
  knowledgeEntryId: string | null;
};

export type Run = { trigger: AiTrigger; userId: string | null };

type Base = {
  entryId: string;
  version: number | null;
  matchBy: 'LINKED' | 'MEANING';
  score: number | null;
  prompt: NonNullable<PromptIssue['base']>;
};

type Prepared = {
  issue: PipelineIssue;
  base: Base | null;
  prompt: PromptIssue;
};

/** Escapes LIKE wildcards so a part name matches as plain text. */
const likeLiteral = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Spec 0042, AC-7 to AC-9: a known fix base per issue, what the AI is shown, one generation call
 * for the whole ticket, and the write that only lands while the issue is unchanged.
 */
@Injectable()
export class SuggestionPipeline {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly embeddings: EmbeddingService,
    private readonly ai: AiGateway,
  ) {}

  async run(
    ticket: PipelineTicket,
    issues: PipelineIssue[],
    run: Run,
  ): Promise<void> {
    if (!issues.length) return;
    // A failed embedding fails the whole run, and the job retries it
    await this.embedMissing(issues);
    const prepared: Prepared[] = [];
    for (const issue of issues) {
      const base = await this.baseFor(issue);
      prepared.push({
        issue,
        base,
        prompt: {
          text: withoutSystemPrefix(issue.description),
          base: base?.prompt ?? null,
          similar: await this.similar(issue.id, ticket.id),
          flags: await this.flags(issue.id),
        },
      });
    }
    const input: PromptInput = {
      plate: ticket.vehicle.plateNumber,
      model: ticket.vehicle.model,
      history: await this.history(ticket),
      issues: prepared.map((p) => p.prompt),
    };

    const started = Date.now();
    let answers: IssueAnswer[];
    try {
      answers = await this.ai.generate(
        { feature: 'SUGGEST', ...run },
        buildSuggestionPrompt(input),
        SUGGESTION_SCHEMA,
        (raw) => validateSuggestions(raw, input),
      );
    } catch (err) {
      if (err instanceof AiPausedError || !(err instanceof AiProviderError)) {
        throw err;
      }
      // AC-9: a matched fix is still worth showing, marked as having no AI part
      const matched = prepared.filter((p) => p.base);
      await this.store(
        ticket,
        matched,
        matched.map(() => null),
        run,
        null,
      );
      // A job retries only for the issues that got nothing; a manual run says it failed
      if (run.trigger === 'MANUAL' || matched.length < prepared.length) {
        throw err;
      }
      return;
    }
    await this.store(ticket, prepared, answers, run, Date.now() - started);
  }

  private async embedMissing(issues: PipelineIssue[]): Promise<void> {
    const stored = await this.prisma.$queryRaw<
      { id: string; model: string; textHash: string }[]
    >`
      SELECT issue_id::text AS id, model, text_hash AS "textHash"
      FROM issue_embeddings
      WHERE issue_id::text IN (${Prisma.join(issues.map((i) => i.id))})
    `;
    const rows = issues.map((issue) => {
      const row = stored.find((s) => s.id === issue.id);
      return {
        id: issue.id,
        description: issue.description,
        model: row?.model ?? null,
        textHash: row?.textHash ?? null,
      };
    });
    await this.embeddings.embedIssues(
      selectStale(rows, this.embeddings.model, rows.length),
    );
  }

  /** The issue's own link, else the closest Active guide at or above `ai.known_fix_match`. */
  private async baseFor(issue: PipelineIssue): Promise<Base | null> {
    let entryId = issue.knowledgeEntryId;
    let score: number | null = null;
    if (!entryId) {
      const floor = this.settings.get('ai.known_fix_match') / 100;
      const [best] = await this.prisma.$queryRaw<
        { id: string; score: number }[]
      >`
        SELECT k.id::text AS id, (1 - (e.embedding <=> q.embedding))::float8 AS score
        FROM issue_embeddings q
        JOIN knowledge_entry_embeddings e ON e.model = q.model
        JOIN knowledge_entries k ON k.id = e.entry_id AND k.status = 'ACTIVE'
        WHERE q.issue_id = ${issue.id}::uuid AND q.model = ${this.embeddings.model}
        ORDER BY e.embedding <=> q.embedding
        LIMIT 1
      `;
      if (!best || best.score < floor) return null;
      entryId = best.id;
      score = best.score;
    }
    const entry = await this.prisma.knowledgeEntry.findUnique({
      where: { id: entryId },
      select: {
        name: true,
        symptoms: true,
        safetyNotes: true,
        version: true,
        steps: { orderBy: { position: 'asc' }, select: { text: true } },
      },
    });
    if (!entry) return null;
    return {
      entryId,
      version: entry.version,
      matchBy: issue.knowledgeEntryId ? 'LINKED' : 'MEANING',
      score,
      prompt: {
        name: entry.name,
        symptoms: entry.symptoms,
        steps: entry.steps.map((s) => s.text),
        safetyNote: entry.safetyNotes,
      },
    };
  }

  /** Up to 5 past issues alike enough: never this ticket, never Cancelled, checked notes only. */
  private async similar(
    issueId: string,
    ticketId: string,
  ): Promise<PromptIssue['similar']> {
    const floor = this.settings.get('ai.similar_floor') / 100;
    const rows = await this.prisma.$queryRaw<
      { id: string; similarity: number }[]
    >`
      SELECT ri.id::text AS id, (1 - (e.embedding <=> q.embedding))::float8 AS similarity
      FROM issue_embeddings q
      JOIN issue_embeddings e ON e.model = q.model AND e.issue_id <> q.issue_id
      JOIN repair_issues ri ON ri.id = e.issue_id
      JOIN repair_tickets t ON t.id = ri.repair_ticket_id
      WHERE q.issue_id = ${issueId}::uuid AND q.model = ${this.embeddings.model}
        AND t.id <> ${ticketId}::uuid
        AND t.repair_status <> 'CANCELLED'
        AND 1 - (e.embedding <=> q.embedding) >= ${floor}
      ORDER BY e.embedding <=> q.embedding
      LIMIT ${SIMILAR_LIMIT}
    `;
    if (!rows.length) return [];
    // The select is the whole of what leaves: no cost and no person
    const issues = await this.prisma.repairIssue.findMany({
      where: { id: { in: rows.map((r) => r.id) } },
      select: {
        id: true,
        description: true,
        fixNoteChecked: true,
        hoursSpent: true,
        repairTicket: {
          select: {
            repairNumber: true,
            repairParts: { select: { description: true } },
          },
        },
      },
    });
    return rows.flatMap((row) => {
      const issue = issues.find((i) => i.id === row.id);
      if (!issue) return [];
      return [
        {
          repairNumber: issue.repairTicket.repairNumber,
          similarity: row.similarity,
          problem: withoutSystemPrefix(issue.description),
          fix: issue.fixNoteChecked,
          parts: issue.repairTicket.repairParts.map((p) => p.description),
          hours: issue.hoursSpent === null ? null : Number(issue.hoursSpent),
        },
      ];
    });
  }

  /** AC-28: the flags on this issue's earlier suggestions. */
  private async flags(issueId: string): Promise<PromptIssue['flags']> {
    return this.prisma.aiFlag.findMany({
      where: { suggestion: { repairIssueId: issueId } },
      orderBy: { createdAt: 'asc' },
      select: { reason: true, note: true },
    });
  }

  private async history(
    ticket: PipelineTicket,
  ): Promise<PromptInput['history']> {
    const tickets = await this.prisma.repairTicket.findMany({
      where: { vehicleId: ticket.vehicleId, id: { not: ticket.id } },
      orderBy: [
        { closedAt: { sort: 'desc', nulls: 'last' } },
        { createdAt: 'desc' },
      ],
      take: HISTORY_LIMIT,
      select: {
        repairNumber: true,
        repairStatus: true,
        issues: {
          orderBy: { createdAt: 'asc' },
          select: { description: true },
        },
      },
    });
    return tickets.map((t) => ({
      repairNumber: t.repairNumber,
      status: t.repairStatus,
      issues: t.issues.map((i) => withoutSystemPrefix(i.description)),
    }));
  }

  /** The average unit cost of matching parts on counted tickets, null when none. */
  private async priced(names: string[]) {
    const parts: { partName: string; estCostPhp: number | null }[] = [];
    for (const partName of names) {
      const [row] = await this.prisma.$queryRaw<{ avg: number | null }[]>`
        SELECT ROUND(AVG(p.unit_cost), 2)::float8 AS avg
        FROM repair_parts p
        JOIN repair_tickets t ON t.id = p.repair_ticket_id
        WHERE t.repair_status <> 'CANCELLED'
          AND p.description ILIKE '%' || ${likeLiteral(partName)} || '%'
      `;
      parts.push({ partName, estCostPhp: row?.avg ?? null });
    }
    return parts;
  }

  /** A null answer is a failed AI part: kept for a matched fix, nothing for a guess. */
  private async store(
    ticket: PipelineTicket,
    prepared: Prepared[],
    answers: IssueAnswer[],
    run: Run,
    latencyMs: number | null,
  ): Promise<void> {
    for (const [i, { issue, base }] of prepared.entries()) {
      const answer = answers[i];
      if (!base && !(answer && 'guess' in answer)) continue;
      const guess =
        answer && 'guess' in answer
          ? { ...answer.guess, parts: await this.priced(answer.guess.parts) }
          : null;
      await this.prisma.$transaction(async (tx) => {
        // Only while the issue still reads what the run read (AC-6). The row lock keeps two
        // writers from both inserting a current suggestion
        await tx.$queryRaw`SELECT id FROM repair_issues WHERE id = ${issue.id}::uuid FOR UPDATE`;
        const now = await tx.repairIssue.findUnique({
          where: { id: issue.id },
          select: { description: true, knowledgeEntryId: true },
        });
        if (
          !now ||
          inputHash(now.description) !== inputHash(issue.description) ||
          now.knowledgeEntryId !== issue.knowledgeEntryId
        ) {
          return;
        }
        await tx.aiIssueSuggestion.updateMany({
          where: { repairIssueId: issue.id, isCurrent: true },
          data: { isCurrent: false },
        });
        await tx.aiIssueSuggestion.create({
          data: {
            repairIssueId: issue.id,
            repairTicketId: ticket.id,
            kind: base ? 'KNOWN_FIX' : 'AI_GUESS',
            knowledgeEntryId: base?.entryId ?? null,
            baseEntryVersion: base?.version ?? null,
            matchScore: base?.score ?? null,
            matchBy: base?.matchBy ?? null,
            notes: answer && 'notes' in answer ? answer.notes : [],
            guess: guess ?? Prisma.DbNull,
            aiStatus: answer ? 'READY' : 'FAILED',
            inputHash: inputHash(issue.description),
            embedModel: this.embeddings.model,
            model: answer ? this.ai.generationModel : null,
            trigger: run.trigger,
            requestedByUserId: run.userId,
            latencyMs,
          },
        });
      });
    }
  }
}
