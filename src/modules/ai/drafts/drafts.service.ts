import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { SettingsService } from '../../../settings/settings.service';
import { ModuleDisabledException } from '../../../settings/module-disabled';
import { PrismaService } from '../../../shared/prisma.service';
import { readableTicketIds } from '../../vrms/ticket-access';
import type { JwtUser } from '../../knowledge/knowledge-actor';
import { changeRows } from '../../knowledge/knowledge-changes';
import { KnowledgeEntryEditorService } from '../../knowledge/knowledge-entry-editor.service';
import { AiGateway, AiPausedError } from '../ai-gateway.service';
import { assertUnderDailyLimit } from '../ai-daily-limit';
import { AiPausedException, AiUnavailableException } from '../ai-errors';
import { AiProviderError } from '../ai-provider';
import {
  buildDraftPrompt,
  draftHours,
  draftName,
  draftParts,
  DRAFT_SCHEMA,
  overlapShare,
  OVERLAP,
  pickSources,
  sourcesForSteps,
  storeStepSources,
  validateDraft,
  type DraftContent,
  type SourceIssue,
} from './draft-rules';

/** Spec 0042, AC-20: Draft with AI, a never published known fix made from checked fix notes. */
@Injectable()
export class DraftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly ai: AiGateway,
    private readonly editor: KnowledgeEntryEditorService,
  ) {}

  /** POST /vrms/ai/drafts */
  async create(
    issueIds: string[],
    user: JwtUser,
    ability: AppAbility,
  ): Promise<{
    entryId: string;
    usedIssueIds: string[];
    totalWithNotes: number;
  }> {
    if (!this.settings.isModuleOn('ai'))
      throw new ModuleDisabledException('ai');
    const rows = await this.prisma.repairIssue.findMany({
      where: {
        id: { in: [...new Set(issueIds)] },
        fixNoteChecked: { not: null },
      },
      select: {
        id: true,
        description: true,
        fixNoteChecked: true,
        hoursSpent: true,
        repairTicket: {
          select: { id: true, repairNumber: true, closedAt: true },
        },
      },
    });
    const withNotes: SourceIssue[] = rows.flatMap((r) =>
      r.fixNoteChecked?.trim()
        ? [
            {
              id: r.id,
              note: r.fixNoteChecked.trim(),
              description: r.description,
              hoursSpent: r.hoursSpent == null ? null : Number(r.hoursSpent),
              ticketId: r.repairTicket.id,
              repairNumber: r.repairTicket.repairNumber,
              closedAt: r.repairTicket.closedAt,
            },
          ]
        : [],
    );
    if (!withNotes.length) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'NO_FIX_NOTES',
        message: 'None of these issues has a checked fix note to draft from.',
      });
    }
    const sources = pickSources(withNotes);
    const usedIssueIds = sources.map((s) => s.id);
    await this.assertNoOpenDraft(usedIssueIds);

    if (!this.ai.enabled) throw new AiUnavailableException();
    const until = await this.ai.pausedUntil();
    if (until) throw pausedError(until);
    await assertUnderDailyLimit(
      this.prisma,
      user.sub,
      this.settings.get('ai.manual_runs_per_day'),
    );

    const categories = await this.prisma.issueCategory.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true },
    });
    let content: DraftContent;
    try {
      content = await this.ai.generate(
        { feature: 'DRAFT', trigger: 'MANUAL', userId: user.sub },
        buildDraftPrompt(sources, categories),
        DRAFT_SCHEMA,
        (raw) => validateDraft(raw, sources, categories),
      );
    } catch (err) {
      if (err instanceof AiPausedError) throw pausedError(err.until);
      if (err instanceof AiProviderError) throw new AiUnavailableException();
      throw err;
    }

    // Facts from the real tickets, never from AI (AC-20)
    const ticketIds = [...new Set(sources.map((s) => s.ticketId))];
    const parts = await this.prisma.repairPart.findMany({
      where: { repairTicketId: { in: ticketIds } },
      select: { repairTicketId: true, description: true, quantity: true },
    });
    const dto = {
      name: content.name,
      categoryId: content.categoryId,
      suggestedPriority: content.suggestedPriority,
      symptoms: content.symptoms,
      descriptionTemplate: content.descriptionTemplate,
      safetyNotes: content.safetyNotes,
      steps: content.steps.map((s) => s.text),
      estimatedHours: draftHours(sources),
      parts: draftParts(
        parts.map((p) => ({
          ticketId: p.repairTicketId,
          description: p.description,
          quantity: p.quantity,
        })),
        ticketIds.length,
      ),
      publish: false,
    };

    const entryId = await this.createDraft(dto, user, ability);
    await this.prisma.$transaction(async (tx) => {
      await tx.aiDraft.create({
        data: {
          knowledgeEntryId: entryId,
          sourceIssueIds: usedIssueIds,
          totalWithNotes: withNotes.length,
          stepSources: storeStepSources(
            content.steps.map((s) => ({
              text: s.text,
              issueIds: s.sourceIssueIds,
            })),
          ),
          model: this.ai.generationModel,
          createdByUserId: user.sub,
          createdByEmail: user.email,
        },
      });
      await tx.knowledgeEntryChange.createMany({
        data: changeRows(user, 'ENTRY_CREATED', { entryId }, [
          { field: 'note', before: null, after: 'Drafted with AI' },
        ]),
      });
    });
    return { entryId, usedIssueIds, totalWithNotes: withNotes.length };
  }

  /** GET /vrms/ai/drafts/:entryId: where each step came from (spec 0046, AC-24: tickets the caller may read). */
  async get(entryId: string, ability: AppAbility) {
    const draft = await this.prisma.aiDraft.findUnique({
      where: { knowledgeEntryId: entryId },
      include: {
        entry: {
          select: {
            status: true,
            version: true,
            steps: { orderBy: { position: 'asc' }, select: { text: true } },
          },
        },
      },
    });
    if (!draft) throw new NotFoundException('No AI draft for this guide');
    const issues = await this.prisma.repairIssue.findMany({
      where: { id: { in: draft.sourceIssueIds } },
      select: {
        id: true,
        description: true,
        repairTicket: { select: { id: true, repairNumber: true } },
      },
    });
    const readable = await readableTicketIds(
      this.prisma,
      ability,
      issues.map((i) => i.repairTicket.id),
    );
    const byId = new Map(
      issues
        .filter((i) => readable.has(i.repairTicket.id))
        .map((i) => [i.id, i]),
    );
    const perStep = sourcesForSteps(draft.stepSources, draft.entry.steps);
    return {
      entryId,
      published: draft.entry.version !== null,
      usedIssueIds: draft.sourceIssueIds,
      totalWithNotes: draft.totalWithNotes,
      createdAt: draft.createdAt,
      steps: draft.entry.steps.map((step, i) => ({
        position: i + 1,
        text: step.text,
        sources: perStep[i].flatMap((id) => {
          const issue = byId.get(id);
          return issue
            ? [
                {
                  issueId: issue.id,
                  ticketId: issue.repairTicket.id,
                  repairNumber: issue.repairTicket.repairNumber,
                  issueText: issue.description,
                },
              ]
            : [];
        }),
      })),
    };
  }

  /** One open AI draft per source set (AC-20): an unpublished draft sharing half or more. */
  private async assertNoOpenDraft(used: string[]) {
    const open = await this.prisma.aiDraft.findMany({
      where: {
        sourceIssueIds: { hasSome: used },
        entry: { version: null, status: 'DRAFT' },
      },
      select: { knowledgeEntryId: true, sourceIssueIds: true },
    });
    const hit = open.find(
      (d) => overlapShare(used, d.sourceIssueIds) >= OVERLAP,
    );
    if (hit) {
      throw new ConflictException({
        statusCode: 409,
        code: 'DRAFT_EXISTS',
        entryId: hit.knowledgeEntryId,
        message: 'A draft was already made from these issues.',
      });
    }
  }

  /** Creates through the editor, trying "(draft 2)" and so on while the name is taken. */
  private async createDraft(
    dto: Record<string, unknown> & { name: string },
    user: JwtUser,
    ability: AppAbility,
  ): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      try {
        const out = await this.editor.create(
          { ...dto, name: draftName(dto.name, attempt) } as never,
          user,
          ability,
        );
        return (out.entry as { id: string }).id;
      } catch (err) {
        const code = (
          err as { getResponse?: () => { code?: string } }
        ).getResponse?.()?.code;
        if (code !== 'DUPLICATE_NAME' || attempt >= 20) throw err;
      }
    }
  }
}

function pausedError(until: Date) {
  return new AiPausedException(
    Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000)),
  );
}
