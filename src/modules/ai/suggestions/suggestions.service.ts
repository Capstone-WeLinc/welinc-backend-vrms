import { Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import type { AiJob, Prisma } from '@prisma/client';
import type { AuthUser } from '../../../auth/account-check';
import {
  type AppAbility,
  canViewCosts,
} from '../../../auth/permissions/ability.factory';
import { subject } from '@casl/ability';
import { SettingsService } from '../../../settings/settings.service';
import { PrismaService } from '../../../shared/prisma.service';
import { readableTickets } from '../../vrms/ticket-access';
import { isFinished } from '../../vrms/ticket-statuses';
import { assertUnderDailyLimit } from '../ai-daily-limit';
import {
  AiBusyException,
  AiPausedException,
  AiTicketClosedException,
  AiUnavailableException,
} from '../ai-errors';
import { AiGateway, AiPausedError } from '../ai-gateway.service';
import { AiProviderError } from '../ai-provider';
import { AiJobQueue } from '../jobs/ai-job-queue';
import { AiJobWorker } from '../jobs/ai-job-worker';
import { RepeatByMeaning } from './repeat-by-meaning';
import { SuggestionPipeline } from './suggestion-pipeline';
import type { Guess } from './suggestion-prompt';
import { outOfDate, stateOf } from './suggestion-rules';

const issueSelect = {
  id: true,
  description: true,
  knowledgeEntryId: true,
  aiHiddenAt: true,
  aiSuggestions: {
    where: { isCurrent: true },
    include: {
      knowledgeEntry: {
        select: {
          id: true,
          name: true,
          status: true,
          version: true,
          safetyNotes: true,
          _count: { select: { steps: true } },
          parts: {
            orderBy: { position: 'asc' },
            select: { name: true, quantity: true },
          },
        },
      },
    },
  },
} satisfies Prisma.RepairIssueSelect;

const ticketInclude = {
  vehicle: { select: { plateNumber: true, model: true } },
  assignments: { include: { mechanic: { select: { authUserId: true } } } },
  issues: { orderBy: { createdAt: 'asc' }, select: issueSelect },
} satisfies Prisma.RepairTicketInclude;

type Ticket = Prisma.RepairTicketGetPayload<{ include: typeof ticketInclude }>;
type Issue = Ticket['issues'][number];

type StoredGuess = Omit<Guess, 'parts'> & {
  parts: { partName: string; estCostPhp: number | null }[];
};

/** The per issue suggestions of a ticket: reading them, "shown", and manual runs. */
@Injectable()
export class SuggestionsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly ai: AiGateway,
    private readonly queue: AiJobQueue,
    private readonly worker: AiJobWorker,
    private readonly pipeline: SuggestionPipeline,
    private readonly repeats: RepeatByMeaning,
  ) {}

  onModuleInit() {
    this.worker.register('SUGGEST', (job) => this.runJob(job));
  }

  /** The SUGGEST job: every issue whose current suggestion is missing or out of date. */
  async runJob(job: AiJob): Promise<void> {
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id: job.repairTicketId },
      include: ticketInclude,
    });
    if (!ticket) return;
    // A finished ticket gets no generation call, only the repeat link step (AC-17)
    if (!isFinished(ticket.repairStatus)) {
      await this.pipeline.run(
        ticket,
        ticket.issues.filter((issue) => this.needsOne(issue)),
        {
          trigger: job.manual ? 'MANUAL' : 'BACKGROUND',
          userId: job.requestedByUserId,
        },
      );
    }
    await this.repeats.run(ticket.id);
  }

  /** GET /vrms/ai/tickets/:ticketId/suggestions (AC-10a). */
  async list(ticketId: string, user: AuthUser, ability: AppAbility) {
    return this.view(await this.readable(ticketId, ability), user, ability);
  }

  /** POST: "Suggest for all issues", or "Suggest again" with an issue id (AC-12). */
  async suggest(
    ticketId: string,
    issueId: string | undefined,
    user: AuthUser,
    ability: AppAbility,
  ) {
    const ticket = await this.readable(ticketId, ability);
    const issues = issueId
      ? ticket.issues.filter((i) => i.id === issueId)
      : ticket.issues;
    if (issueId && !issues.length) {
      throw new NotFoundException('Issue not found on this ticket');
    }
    if (isFinished(ticket.repairStatus)) throw new AiTicketClosedException();
    if (!this.ai.enabled) throw new AiUnavailableException();
    const until = await this.ai.pausedUntil();
    if (until) throw pausedError(until);
    await assertUnderDailyLimit(
      this.prisma,
      user.sub,
      this.settings.get('ai.manual_runs_per_day'),
    );

    const job = await this.queue.claimManual('SUGGEST', ticketId, user.sub);
    if (!job) throw new AiBusyException();
    try {
      await this.pipeline.run(ticket, issues, {
        trigger: 'MANUAL',
        userId: user.sub,
      });
    } catch (err) {
      if (err instanceof AiPausedError) throw pausedError(err.until);
      if (err instanceof AiProviderError) throw new AiUnavailableException();
      throw err;
    } finally {
      // A manual run is never retried; the person can press again
      await this.queue.finish(job);
    }
    return this.list(ticketId, user, ability);
  }

  /**
   * Stamps `shownAt` once, only for a caller who can link on this ticket; anyone else's view
   * writes nothing (AC-10b).
   */
  async shown(id: string, ability: AppAbility): Promise<void> {
    const scope = readableTickets(ability);
    const row = scope
      ? await this.prisma.aiIssueSuggestion.findFirst({
          where: { id, repairTicket: scope },
          select: {
            repairTicket: {
              include: { assignments: ticketInclude.assignments },
            },
          },
        })
      : null;
    if (!row) throw new NotFoundException('Suggestion not found');
    const target = subject('RepairTicket', row.repairTicket);
    if (!ability.can('administer', target) && !ability.can('work', target)) {
      return;
    }
    await this.prisma.aiIssueSuggestion.updateMany({
      where: { id, shownAt: null },
      data: { shownAt: new Date() },
    });
  }

  private async readable(
    ticketId: string,
    ability: AppAbility,
  ): Promise<Ticket> {
    const scope = readableTickets(ability);
    const ticket = scope
      ? await this.prisma.repairTicket.findFirst({
          where: { AND: [scope, { id: ticketId }] },
          include: ticketInclude,
        })
      : null;
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    return ticket;
  }

  private isStale(issue: Issue): boolean {
    const [current] = issue.aiSuggestions;
    return outOfDate(
      current,
      issue,
      current.knowledgeEntry,
      this.ai.embedModel,
    );
  }

  private needsOne(issue: Issue): boolean {
    return !issue.aiSuggestions.length || this.isStale(issue);
  }

  // Spec 0042 AC-3: whether AI can run right now, for buttons outside a ticket (To review)
  async status(): Promise<{ aiUsable: boolean; pausedUntil: Date | null }> {
    const until = await this.ai.pausedUntil();
    return { aiUsable: this.ai.enabled && !until, pausedUntil: until };
  }

  private async view(ticket: Ticket, user: AuthUser, ability: AppAbility) {
    const until = await this.ai.pausedUntil();
    const aiUsable = this.ai.enabled && !until;
    const job = await this.prisma.aiJob.findFirst({
      where: {
        repairTicketId: ticket.id,
        kind: 'SUGGEST',
        status: { in: ['PENDING', 'RUNNING'] },
      },
      select: { id: true },
    });
    const flags = await this.prisma.aiFlag.findMany({
      where: {
        userId: user.sub,
        suggestion: { repairTicketId: ticket.id, isCurrent: true },
      },
      select: { suggestionId: true, reason: true, note: true },
    });
    const costs = canViewCosts(ability);

    return {
      aiUsable,
      pausedUntil: until,
      issues: ticket.issues.map((issue) => {
        // With AI unusable nothing of it shows, stored or not (AC-3)
        const current = aiUsable ? issue.aiSuggestions[0] : undefined;
        const stale = current ? this.isStale(issue) : false;
        const state = aiUsable
          ? stateOf(current ? { outOfDate: stale } : null, !!job)
          : 'NONE';
        if (!current || state !== 'READY') {
          return { issueId: issue.id, state, suggestion: null };
        }
        // A safety flag hides every suggestion of the issue; a review hides just this one
        const hidden = issue.aiHiddenAt
          ? ('SAFETY' as const)
          : current.hiddenAt
            ? ('REVIEW' as const)
            : null;
        const guess = current.guess as StoredGuess | null;
        const entry = current.knowledgeEntry;
        const mine = flags.find((f) => f.suggestionId === current.id);
        return {
          issueId: issue.id,
          state,
          suggestion: {
            id: current.id,
            kind: current.kind,
            aiStatus: current.aiStatus,
            matchBy: current.matchBy,
            matchPercent:
              current.matchBy === 'MEANING' && current.matchScore !== null
                ? Math.round(current.matchScore * 100)
                : null,
            entry: entry
              ? {
                  id: entry.id,
                  name: entry.name,
                  stepCount: entry._count.steps,
                  parts: entry.parts,
                  safetyNote: entry.safetyNotes,
                }
              : null,
            hidden,
            notes: hidden ? [] : (current.notes as string[]),
            guess:
              hidden || !guess
                ? null
                : {
                    ...guess,
                    parts: guess.parts.map((p) => ({
                      partName: p.partName,
                      estCostPhp: costs ? p.estCostPhp : null,
                    })),
                  },
            myFlag: mine ? { reason: mine.reason, note: mine.note } : null,
            createdAt: current.createdAt,
          },
        };
      }),
    };
  }
}

function pausedError(until: Date) {
  return new AiPausedException(
    Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000)),
  );
}
