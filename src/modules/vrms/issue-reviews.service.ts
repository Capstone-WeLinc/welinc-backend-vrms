import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { subject } from '@casl/ability';
import { Prisma, RepairStatus, IssueReviewMark } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import {
  type Actor,
  auditData,
  issueReviewEvent,
  whoName,
} from './audit-events';
import { ReviewIssueDto } from './dto/review-issue.dto';
import {
  issueReview,
  NO_REVIEW,
  TICKET_NOT_FOR_VERIFICATION,
} from './issue-reviews';
import { STALE_TICKET } from './ticket-knowledge';

const ownerAssignments = {
  include: { mechanic: { select: { authUserId: true } } },
} satisfies Prisma.RepairTicket$assignmentsArgs;

/**
 * Spec 0035 child 0002: the verifier marks one issue Good or Not fixed, or clears the mark. The
 * ticket row is locked like a step tick, lastActivityAt moves, and updatedAt stays as stored, so
 * a run of marks never makes an open edit (or the phone's copy) stale and the close needs no
 * reload. A mark that changes nothing writes nothing.
 */
@Injectable()
export class IssueReviewsService {
  private readonly logger = new Logger(IssueReviewsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async review(
    id: string,
    issueId: string,
    dto: ReviewIssueDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const note = dto.mark ? dto.note?.trim() || null : null;
    const result = await this.prisma.$transaction(async (tx) => {
      // The row lock a status move and a step tick take, so a mark and a close run in order
      await tx.$queryRaw`SELECT id FROM repair_tickets WHERE id = ${id}::uuid FOR UPDATE`;
      const ticket = await tx.repairTicket.findUnique({
        where: { id },
        include: { assignments: ownerAssignments },
      });
      if (!ticket) throw new NotFoundException('Repair ticket not found');
      // Spec 0014, AC-13: the crew can't check their own work
      if (!ability.can('verify', subject('RepairTicket', ticket))) {
        throw new ForbiddenException(
          "Someone else must verify work on a ticket you're assigned to.",
        );
      }
      const issue = await tx.repairIssue.findFirst({
        where: { id: issueId, repairTicketId: id },
      });
      if (!issue) throw new NotFoundException('Issue not found on this ticket');
      if (ticket.repairStatus !== RepairStatus.FOR_VERIFICATION) {
        throw new ConflictException({
          statusCode: 409,
          code: TICKET_NOT_FOR_VERIFICATION,
          message:
            'Issues can only be checked while the ticket is For verification.',
        });
      }
      if (ticket.updatedAt.toISOString() !== dto.lastUpdatedAt) {
        throw new ConflictException(STALE_TICKET);
      }

      const before = { mark: issue.reviewMark, note: issue.reviewNote };
      const after = { mark: dto.mark, note };
      if (before.mark === after.mark && before.note === after.note) {
        return { issue, updatedAt: ticket.updatedAt };
      }

      const now = new Date();
      const saved = await tx.repairIssue.update({
        where: { id: issueId },
        data: dto.mark
          ? {
              reviewMark: dto.mark,
              reviewNote: note,
              reviewedByUserId: user.sub,
              reviewedByName: whoName(user),
              reviewedAt: now,
              // Spec 0044, AC-21: the first return stays, whatever later checks say
              ...(dto.mark === IssueReviewMark.NOT_FIXED &&
                !issue.firstReturnedAt && { firstReturnedAt: now }),
            }
          : NO_REVIEW,
      });
      await tx.auditLog.create({
        data: {
          repairTicketId: id,
          ...auditData(user, issueReviewEvent(issueId, before, after), now),
        },
      });
      // updatedAt passed as stored, so @updatedAt leaves it alone
      await tx.repairTicket.update({
        where: { id },
        data: { lastActivityAt: now, updatedAt: ticket.updatedAt },
      });
      this.logger.log(
        `Issue ${issueId} on ${ticket.repairNumber} marked ${dto.mark ?? 'unchecked'} by ${user.email}`,
      );
      return { issue: saved, updatedAt: ticket.updatedAt };
    });

    return {
      issueId,
      review: issueReview(result.issue),
      updatedAt: result.updatedAt.toISOString(),
    };
  }
}
