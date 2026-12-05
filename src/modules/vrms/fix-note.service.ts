import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { subject } from '@casl/ability';
import { RepairStatus } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { noteHash } from '../ai/tidy/tidy-rules';
import {
  type Actor,
  auditData,
  fixNoteCheckedEvent,
  whoName,
} from './audit-events';
import type { FixNoteChoiceDto } from './dto/fix-note-choice.dto';
import { fixNoteView } from './fix-note-tidy';
import { readableTickets } from './ticket-access';

const ownerAssignments = {
  include: { mechanic: { select: { authUserId: true } } },
} as const;

/**
 * Spec 0042, AC-22: the verifier picks Use (the tidy), Edit (5 to 500 characters) or Keep original
 * for one issue's "What fixed it" note, while the ticket is For verification or Closed. Not a
 * ticket edit: no lock and no reason, but an audit row. Works with AI off (Edit, Keep original).
 */
@Injectable()
export class FixNoteService {
  constructor(private readonly prisma: PrismaService) {}

  async choose(
    id: string,
    issueId: string,
    dto: FixNoteChoiceDto,
    user: Actor,
    ability: AppAbility,
  ) {
    const scope = readableTickets(ability);
    const issue = await this.prisma.$transaction(async (tx) => {
      // The row lock a status move takes, so a pick and a close run in order
      await tx.$queryRaw`SELECT id FROM repair_tickets WHERE id = ${id}::uuid FOR UPDATE`;
      const ticket = scope
        ? await tx.repairTicket.findFirst({
            where: { AND: [scope, { id }] },
            include: { assignments: ownerAssignments },
          })
        : null;
      if (!ticket) throw new NotFoundException('Repair ticket not found');
      if (!ability.can('verify', subject('RepairTicket', ticket))) {
        throw new ForbiddenException(
          "Someone else must verify work on a ticket you're assigned to.",
        );
      }
      const issue = await tx.repairIssue.findFirst({
        where: { id: issueId, repairTicketId: id },
      });
      if (!issue) throw new NotFoundException('Issue not found on this ticket');
      const note = issue.resolutionNote?.trim();
      if (
        !note ||
        (ticket.repairStatus !== RepairStatus.FOR_VERIFICATION &&
          ticket.repairStatus !== RepairStatus.CLOSED)
      ) {
        throw new ConflictException({
          statusCode: 409,
          code: 'FIX_NOTE_NOT_READY',
          message:
            'A fix note can be checked once the ticket is For verification or Closed, and only when it has one.',
        });
      }

      let checked: string;
      let state: 'USED' | 'EDITED' | 'ORIGINAL_KEPT';
      if (dto.choice === 'USE') {
        // Allowed whenever a tidy exists for the current note, whatever the state (AC-22)
        if (!issue.fixNoteTidy || issue.fixNoteTidyHash !== noteHash(note)) {
          throw new ConflictException({
            statusCode: 409,
            code: 'NO_TIDY',
            message: 'There is no tidy wording for this note.',
          });
        }
        checked = issue.fixNoteTidy;
        state = 'USED';
      } else if (dto.choice === 'EDIT') {
        checked = dto.text!;
        state = 'EDITED';
      } else {
        checked = note;
        state = 'ORIGINAL_KEPT';
      }

      const now = new Date();
      const saved = await tx.repairIssue.update({
        where: { id: issueId },
        data: {
          fixNoteChecked: checked,
          fixNoteTidyState: state,
          fixNoteTidyHash: noteHash(note),
          fixNoteCheckedById: user.sub,
          fixNoteCheckedByName: whoName(user),
          fixNoteCheckedAt: now,
        },
      });
      await tx.auditLog.create({
        data: {
          repairTicketId: id,
          ...auditData(
            user,
            fixNoteCheckedEvent(issueId, issue.fixNoteChecked, checked, state),
            now,
          ),
        },
      });
      // updatedAt stays as stored, like an issue mark: a pick never makes an open edit stale
      await tx.repairTicket.update({
        where: { id },
        data: { lastActivityAt: now, updatedAt: ticket.updatedAt },
      });
      return saved;
    });
    return { issueId, fixNote: fixNoteView(issue) };
  }
}
