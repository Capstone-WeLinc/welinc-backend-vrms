import { Injectable } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import { AttachmentsService } from '../attachments/attachments.service';
import { readChanges } from './audit-events';

export type TicketRowFacts = {
  sendBackCount: number;
  afterPhotoCount: number | null;
  afterPhotoThumbUrl: string | null;
  /** Who last moved the ticket into For verification; null unless it waits for sign off. */
  sentForSignOffByName: string | null;
};

/** VRMS spec 0035, AC-36: what list rows carry, read once for the whole page. */
@Injectable()
export class TicketRowFactsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly attachments: AttachmentsService,
  ) {}

  async add<T extends { id: string; status: string }>(
    rows: T[],
  ): Promise<(T & TicketRowFacts)[]> {
    if (rows.length === 0) return [];
    const waiting = rows
      .filter((r) => r.status === RepairStatus.FOR_VERIFICATION)
      .map((r) => r.id);
    const [{ sendBacks, senders }, photos] = await Promise.all([
      this.statusFacts(rows.map((r) => r.id)),
      this.attachments.afterPhotoSummaries(waiting),
    ]);
    return rows.map((row) => {
      const photo = photos.get(row.id);
      const isWaiting = row.status === RepairStatus.FOR_VERIFICATION;
      return {
        ...row,
        sendBackCount: sendBacks.get(row.id) ?? 0,
        afterPhotoCount: isWaiting ? (photo?.count ?? 0) : null,
        afterPhotoThumbUrl: photo?.thumbnailUrl ?? null,
        sentForSignOffByName: isWaiting ? (senders.get(row.id) ?? null) : null,
      };
    });
  }

  /**
   * One read of the page's status moves, oldest first. The send backs count the moves
   * lastRejection reads as one (an override never is); the sender is the actor of the newest move
   * into For verification, an Admin override included.
   */
  private async statusFacts(ids: string[]): Promise<{
    sendBacks: Map<string, number>;
    senders: Map<string, string | null>;
  }> {
    const logs = await this.prisma.auditLog.findMany({
      where: {
        repairTicketId: { in: ids },
        action: { in: ['STATUS_CHANGE', 'STATUS_OVERRIDE'] },
      },
      select: {
        repairTicketId: true,
        action: true,
        changes: true,
        actorName: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const counts = new Map<string, number>();
    const senders = new Map<string, string | null>();
    for (const log of logs) {
      const move = readChanges(log.changes).find(
        (c) => c.field === 'repairStatus',
      );
      if (log.repairTicketId && move?.after === RepairStatus.FOR_VERIFICATION) {
        senders.set(log.repairTicketId, log.actorName);
      }
      if (
        log.action !== 'STATUS_CHANGE' ||
        move?.before !== RepairStatus.FOR_VERIFICATION ||
        move.after !== RepairStatus.IN_PROGRESS ||
        !log.repairTicketId
      ) {
        continue;
      }
      counts.set(log.repairTicketId, (counts.get(log.repairTicketId) ?? 0) + 1);
    }
    return { sendBacks: counts, senders };
  }
}
