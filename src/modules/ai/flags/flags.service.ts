import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuthUser } from '../../../auth/account-check';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { PrismaService } from '../../../shared/prisma.service';
import { readableTickets } from '../../vrms/ticket-access';
import type { FlagDto, ReviewFlagsDto } from '../dto/flag.dto';

/**
 * Flags on AI notes and guesses, and the reviewer's decision (spec 0042, AC-27). One flag per
 * person and suggestion. Unsafe hides the AI part of the issue for everyone, and only a reviewer
 * unhides it: removing the flag does not.
 */
@Injectable()
export class FlagsService {
  constructor(private readonly prisma: PrismaService) {}

  async flag(
    suggestionId: string,
    dto: FlagDto,
    user: AuthUser,
    ability: AppAbility,
  ) {
    const suggestion = await this.readable(suggestionId, ability);
    const note = dto.note?.trim() || null;
    return this.prisma.$transaction(async (tx) => {
      // A changed flag is open again, even after a reviewer settled the earlier one
      const data = {
        reason: dto.reason,
        note,
        userName: user.name,
        status: 'OPEN' as const,
        resolvedByUserId: null,
        resolvedByName: null,
        resolvedAt: null,
      };
      const flag = await tx.aiFlag.upsert({
        where: { suggestionId_userId: { suggestionId, userId: user.sub } },
        create: { suggestionId, userId: user.sub, ...data },
        update: data,
      });
      if (dto.reason === 'UNSAFE') {
        await tx.repairIssue.updateMany({
          where: { id: suggestion.repairIssueId, aiHiddenAt: null },
          data: { aiHiddenAt: new Date() },
        });
      }
      return { reason: flag.reason, note: flag.note };
    });
  }

  /** Takes the caller's own flag away; an Unsafe hide stays until a reviewer clears it. */
  async unflag(
    suggestionId: string,
    user: AuthUser,
    ability: AppAbility,
  ): Promise<void> {
    await this.readable(suggestionId, ability);
    await this.prisma.aiFlag.deleteMany({
      where: { suggestionId, userId: user.sub },
    });
  }

  /** Keep showing or Hide, for every open flag on the suggestion (AC-27). */
  async review(suggestionId: string, dto: ReviewFlagsDto, user: AuthUser) {
    return this.prisma.$transaction(async (tx) => {
      const suggestion = await tx.aiIssueSuggestion.findUnique({
        where: { id: suggestionId },
        select: { id: true, repairIssueId: true },
      });
      if (!suggestion) throw new NotFoundException('Suggestion not found');
      const open = await tx.aiFlag.findMany({
        where: { suggestionId, status: 'OPEN' },
        select: { id: true, reason: true },
      });
      if (!open.length) {
        throw new ConflictException({
          statusCode: 409,
          code: 'NOTHING_TO_REVIEW',
          message: 'This suggestion has no open flags.',
        });
      }
      const now = new Date();
      const keep = dto.decision === 'KEEP';
      await tx.aiFlag.updateMany({
        where: { id: { in: open.map((f) => f.id) } },
        data: {
          status: keep ? 'KEPT' : 'HIDDEN',
          resolvedByUserId: user.sub,
          resolvedByName: user.name,
          resolvedAt: now,
        },
      });
      await tx.aiIssueSuggestion.update({
        where: { id: suggestionId },
        data: { hiddenAt: keep ? null : now },
      });
      // Keeping an Unsafe suggestion lets later ones show again; hiding keeps the issue hidden
      if (keep && open.some((f) => f.reason === 'UNSAFE')) {
        await tx.repairIssue.update({
          where: { id: suggestion.repairIssueId },
          data: { aiHiddenAt: null },
        });
      }
      return { resolved: open.length, decision: dto.decision };
    });
  }

  private async readable(suggestionId: string, ability: AppAbility) {
    const scope = readableTickets(ability);
    const suggestion = scope
      ? await this.prisma.aiIssueSuggestion.findFirst({
          where: { id: suggestionId, repairTicket: scope },
          select: { id: true, repairIssueId: true },
        })
      : null;
    if (!suggestion) throw new NotFoundException('Suggestion not found');
    return suggestion;
  }
}
