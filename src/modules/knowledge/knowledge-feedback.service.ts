import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { subject } from '@casl/ability';
import { FeedbackKind, FixFeedbackReason, RepairStatus } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { actorFields } from '../vrms/audit-events';
import {
  NotificationsService,
  personActor,
} from '../notifications/notifications.service';
import { assertPublishes, JwtUser } from './knowledge-actor';
import { saveNotFollowed } from './knowledge-feedback';
import { ClearFeedbackDto, CreateFeedbackDto } from './dto/feedback.dto';

/** Spec 0044 AC-31 to AC-33: Flag, Not followed, and clearing an Unsafe flag. */
@Injectable()
export class KnowledgeFeedbackService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  async create(dto: CreateFeedbackDto, user: JwtUser, ability: AppAbility) {
    const note = dto.note?.trim() || null;
    if (dto.reason === FixFeedbackReason.OTHER && !note) {
      throw new BadRequestException('Say what is wrong when you pick Other.');
    }
    if (
      dto.kind === FeedbackKind.NOT_FOLLOWED &&
      dto.reason === FixFeedbackReason.UNSAFE
    ) {
      throw new BadRequestException(
        'Use Flag to say a fix is unsafe. Not followed has no Unsafe reason.',
      );
    }
    const entry = await this.prisma.knowledgeEntry.findUnique({
      where: { id: dto.entryId },
      select: { id: true, version: true },
    });
    if (!entry || entry.version === null) {
      throw new NotFoundException('Guide not found');
    }
    const who = actorFields(user);
    const author = {
      createdById: user.sub,
      createdByName: who.actorName,
      createdByEmail: user.email,
    };

    if (dto.kind === FeedbackKind.FLAG) {
      // The flag keeps a link to the issue, so an id that is not there is a 404, not a database error
      if (dto.issueId) {
        const found = await this.prisma.repairIssue.count({
          where: { id: dto.issueId },
        });
        if (!found) throw new NotFoundException('Issue not found');
      }
      const open = await this.prisma.knowledgeFeedback.findFirst({
        where: {
          entryId: entry.id,
          kind: FeedbackKind.FLAG,
          createdById: user.sub,
          handledAt: null,
        },
      });
      const data = {
        reason: dto.reason,
        note,
        entryVersion: entry.version,
        repairIssueId: dto.issueId ?? null,
      };
      return open
        ? this.prisma.knowledgeFeedback.update({
            where: { id: open.id },
            data,
          })
        : this.prisma.knowledgeFeedback.create({
            data: {
              entryId: entry.id,
              kind: FeedbackKind.FLAG,
              ...author,
              ...data,
            },
          });
    }

    // NOT_FOLLOWED: one open row per issue, from someone who works that issue
    if (!dto.issueId) {
      throw new BadRequestException('Say which issue did not follow the fix.');
    }
    const issue = await this.prisma.repairIssue.findUnique({
      where: { id: dto.issueId },
      include: {
        repairTicket: {
          include: {
            assignments: {
              include: { mechanic: { select: { authUserId: true } } },
            },
          },
        },
      },
    });
    if (!issue) throw new NotFoundException('Issue not found');
    const target = subject('RepairTicket', issue.repairTicket);
    if (!ability.can('work', target) && !ability.can('administer', target)) {
      throw new ForbiddenException(
        'You are not assigned to this repair ticket',
      );
    }
    if (issue.knowledgeEntryId !== entry.id) {
      throw new BadRequestException('This issue is not linked to that guide.');
    }
    if (issue.repairTicket.repairStatus === RepairStatus.CANCELLED) {
      throw new BadRequestException('This ticket was cancelled.');
    }
    return saveNotFollowed(this.prisma, {
      issueId: issue.id,
      entryId: entry.id,
      entryVersion: issue.knowledgeVersion ?? entry.version,
      reason: dto.reason,
      note,
      author,
    });
  }

  /** POST /feedback/:id/clear: a publisher clears an Unsafe flag with a written reason (AC-32). */
  async clear(
    id: string,
    dto: ClearFeedbackDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    assertPublishes(ability);
    const row = await this.prisma.knowledgeFeedback.findUnique({
      where: { id },
      include: { entry: { select: { name: true } } },
    });
    if (!row) throw new NotFoundException('Feedback not found');
    if (
      row.kind !== FeedbackKind.FLAG ||
      row.reason !== FixFeedbackReason.UNSAFE
    ) {
      throw new BadRequestException(
        'Only an unsafe flag is cleared by hand. Other feedback is handled by a publish or Mark reviewed.',
      );
    }
    if (row.handledAt)
      throw new BadRequestException('This flag is already handled.');
    const who = actorFields(user);
    return this.prisma.$transaction(async (tx) => {
      const handled = await tx.knowledgeFeedback.update({
        where: { id },
        data: {
          handledAt: new Date(),
          handledById: user.sub,
          handledByName: who.actorName,
          handledNote: dto.note,
        },
      });
      await this.notifications.notify(tx, personActor(user), [
        {
          type: 'knowledge.flag_outcome' as const,
          data: {
            recipientUserId: row.createdById,
            entryId: row.entryId,
            guideName: row.entry.name,
            reason: dto.note,
          },
        },
      ]);
      return handled;
    });
  }
}
