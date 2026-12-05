import { Injectable, OnModuleInit } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { SettingsService } from '../../../settings/settings.service';
import { PrismaService } from '../../../shared/prisma.service';
import { KnowledgeEntryEvents } from '../../knowledge/knowledge-entry-events';
import { OPEN_STATUSES } from '../../vrms/ticket-statuses';
import { AiJobQueue } from '../jobs/ai-job-queue';

type Client = Pick<
  Prisma.TransactionClient,
  '$executeRaw' | 'aiJob' | 'aiIssueSuggestion'
>;

/** What the ticket and guide paths call when a suggestion may have gone out of date (AC-6). */
@Injectable()
export class AiTriggers implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly queue: AiJobQueue,
    private readonly events?: KnowledgeEntryEvents,
  ) {}

  onModuleInit() {
    this.events?.onChanged((id, tx) => this.entryChanged(id, tx));
  }

  private get on(): boolean {
    return (
      this.settings.isModuleOn('ai') &&
      this.settings.get('ai.background_suggestions')
    );
  }

  /** A ticket created, or an issue added, reworded, linked or unlinked. */
  async ticketChanged(ticketId: string, client: Client = this.prisma) {
    if (!this.on) return;
    await this.queue.enqueue('SUGGEST', [ticketId], client);
  }

  /** A guide deactivated or newly published: every open ticket built on it. */
  async entryChanged(entryId: string, client: Client = this.prisma) {
    if (!this.on) return;
    const rows = await client.aiIssueSuggestion.findMany({
      where: {
        knowledgeEntryId: entryId,
        isCurrent: true,
        repairTicket: { repairStatus: { in: OPEN_STATUSES } },
      },
      select: { repairTicketId: true },
      distinct: ['repairTicketId'],
    });
    await this.queue.enqueue(
      'SUGGEST',
      rows.map((r) => r.repairTicketId),
      client,
    );
  }
}
