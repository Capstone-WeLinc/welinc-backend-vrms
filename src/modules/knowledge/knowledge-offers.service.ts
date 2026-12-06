import { Injectable, NotFoundException } from '@nestjs/common';
import { subject } from '@casl/ability';
import { RepairStatus } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { JwtUser } from './knowledge-actor';
import { RecordOffersDto } from './dto/offers.dto';
import { recordOffers } from './knowledge-offers';

/** POST /vrms/knowledge/offers (spec 0044 AC-38). */
@Injectable()
export class KnowledgeOffersService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Writes a row only when the caller can link a fix on that issue (ticket.work on a ticket they
   * work, or ticket.administer) and the ticket is not Closed or Cancelled. Anyone else gets a
   * quiet 204 with no row.
   */
  async record(dto: RecordOffersDto, user: JwtUser, ability: AppAbility) {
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
    const ticket = issue.repairTicket;
    if (
      ticket.repairStatus === RepairStatus.CLOSED ||
      ticket.repairStatus === RepairStatus.CANCELLED
    ) {
      return;
    }
    const target = subject('RepairTicket', ticket);
    if (!ability.can('work', target) && !ability.can('administer', target)) {
      return;
    }
    await this.prisma.$transaction((tx) =>
      recordOffers(tx, issue.id, dto.offers, user.sub),
    );
  }
}
