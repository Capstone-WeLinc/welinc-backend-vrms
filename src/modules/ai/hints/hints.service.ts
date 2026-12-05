import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../../../auth/account-check';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { SettingsService } from '../../../settings/settings.service';
import { PrismaService } from '../../../shared/prisma.service';
import { readableTickets } from '../../vrms/ticket-access';
import { AiGateway } from '../ai-gateway.service';
import type { HintsDto } from '../dto/hints.dto';
import { embeddingText, vectorLiteral } from '../embedding.service';
import { GuideWordSearch, NoGuideWordSearch } from './guide-word-search';
import {
  alreadyListed,
  daysBetween,
  issueNumber,
  percent,
} from './hints-rules';

const HINT_LIMIT = 3;

export type HintsView = {
  meaning: boolean;
  knownFixes: { entryId: string; name: string; match: number | null }[];
  alreadyListed: number[];
  alreadyOpen: { ticketId: string; repairNumber: string; issue: number }[];
  repeat: {
    ticketId: string;
    repairNumber: string;
    issue: number;
    daysAgo: number;
  }[];
};

type Near = { id: string; ticketId: string; closedAt: Date | null };

/** Hints while an issue is typed (spec 0042, AC-15, AC-16). AI trouble is a words only answer, never an error. */
@Injectable()
export class HintsService {
  private readonly words: GuideWordSearch;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly ai: AiGateway,
    @Optional() words?: GuideWordSearch,
  ) {
    this.words = words ?? new NoGuideWordSearch();
  }

  async hints(
    dto: HintsDto,
    user: AuthUser,
    ability: AppAbility,
  ): Promise<HintsView> {
    const scope = readableTickets(ability);
    const ticket = dto.ticketId
      ? await this.readable(dto.ticketId, scope)
      : null;
    const vehicleId = ticket?.vehicleId ?? dto.vehicleId ?? null;

    const vectors = await this.embedAll(user, [
      dto.text,
      ...(dto.draftIssues ?? []),
    ]);
    if (!vectors) return this.byWords(dto.text);

    const [typed, ...drafts] = vectors;
    const floor = this.settings.get('ai.repeat_match') / 100;
    const [knownFixes, open, repeat] = await Promise.all([
      this.guides(typed),
      ticket ? this.openOnTicket(ticket.id, dto.issueId, typed, floor) : [],
      vehicleId
        ? this.recent(vehicleId, ticket?.id ?? null, typed, floor, scope)
        : [],
    ]);
    return {
      meaning: true,
      knownFixes,
      alreadyListed: alreadyListed(typed, drafts, floor),
      alreadyOpen: open,
      repeat,
    };
  }

  /** One embed call for the typed text and the draft issues; null when AI is unusable (AC-15). */
  private async embedAll(
    user: AuthUser,
    texts: string[],
  ): Promise<number[][] | null> {
    if (!this.ai.enabled || (await this.ai.pausedUntil())) return null;
    try {
      return await this.ai.embed(
        { feature: 'HINTS', trigger: 'MANUAL', userId: user.sub },
        texts.map(embeddingText),
        'RETRIEVAL_QUERY',
      );
    } catch {
      // Paused or failed provider: the gateway already logged it and fed the pause (AC-14)
      return null;
    }
  }

  private async byWords(text: string): Promise<HintsView> {
    const hits = await this.words.search(text, HINT_LIMIT);
    return {
      meaning: false,
      knownFixes: hits.map((h) => ({ ...h, match: null })),
      alreadyListed: [],
      alreadyOpen: [],
      repeat: [],
    };
  }

  private async readable(
    ticketId: string,
    scope: Prisma.RepairTicketWhereInput | null,
  ) {
    const ticket = scope
      ? await this.prisma.repairTicket.findFirst({
          where: { AND: [scope, { id: ticketId }] },
          select: { id: true, vehicleId: true },
        })
      : null;
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    return ticket;
  }

  private async guides(vector: number[]): Promise<HintsView['knownFixes']> {
    const floor = this.settings.get('ai.similar_floor') / 100;
    const literal = vectorLiteral(vector);
    const rows = await this.prisma.$queryRaw<
      { id: string; name: string; score: number }[]
    >`
      SELECT k.id::text AS id, k.name, (1 - (e.embedding <=> ${literal}::vector))::float8 AS score
      FROM knowledge_entry_embeddings e
      JOIN knowledge_entries k ON k.id = e.entry_id AND k.status = 'ACTIVE'
      WHERE e.model = ${this.ai.embedModel}
        AND 1 - (e.embedding <=> ${literal}::vector) >= ${floor}
      ORDER BY e.embedding <=> ${literal}::vector
      LIMIT ${HINT_LIMIT}
    `;
    return rows.map((r) => ({
      entryId: r.id,
      name: r.name,
      match: percent(r.score),
    }));
  }

  /** The closest other issue on this ticket at or above the floor ("Already open"). */
  private async openOnTicket(
    ticketId: string,
    exceptIssueId: string | undefined,
    vector: number[],
    floor: number,
  ): Promise<HintsView['alreadyOpen']> {
    const literal = vectorLiteral(vector);
    const [near] = await this.prisma.$queryRaw<Near[]>`
      SELECT ri.id::text AS id, ri.repair_ticket_id::text AS "ticketId", NULL::timestamptz AS "closedAt"
      FROM issue_embeddings e
      JOIN repair_issues ri ON ri.id = e.issue_id
      WHERE ri.repair_ticket_id = ${ticketId}::uuid
        AND e.model = ${this.ai.embedModel}
        AND (${exceptIssueId ?? null}::uuid IS NULL OR ri.id <> ${exceptIssueId ?? null}::uuid)
        AND 1 - (e.embedding <=> ${literal}::vector) >= ${floor}
      ORDER BY e.embedding <=> ${literal}::vector
      LIMIT 1
    `;
    if (!near) return [];
    const [named] = await this.name([near]);
    return named
      ? [{ ticketId, repairNumber: named.repairNumber, issue: named.issue }]
      : [];
  }

  /** The closest issue on the same truck's tickets closed within the repeat window ("Repeat repair"). */
  private async recent(
    vehicleId: string,
    exceptTicketId: string | null,
    vector: number[],
    floor: number,
    scope: Prisma.RepairTicketWhereInput | null,
  ): Promise<HintsView['repeat']> {
    const days = this.settings.get('tickets.repeat_repair_days');
    const literal = vectorLiteral(vector);
    const [near] = await this.prisma.$queryRaw<Near[]>`
      SELECT ri.id::text AS id, t.id::text AS "ticketId", t.closed_at AS "closedAt"
      FROM issue_embeddings e
      JOIN repair_issues ri ON ri.id = e.issue_id
      JOIN repair_tickets t ON t.id = ri.repair_ticket_id
      WHERE t.vehicle_id = ${vehicleId}::uuid
        AND t.repair_status = 'CLOSED'
        AND t.closed_at >= now() - make_interval(days => ${days})
        AND (${exceptTicketId}::uuid IS NULL OR t.id <> ${exceptTicketId}::uuid)
        AND e.model = ${this.ai.embedModel}
        AND 1 - (e.embedding <=> ${literal}::vector) >= ${floor}
      ORDER BY e.embedding <=> ${literal}::vector, t.closed_at DESC
      LIMIT 1
    `;
    if (!near || !scope) return [];
    // Only tickets the caller can read are named (AC-16)
    const visible = await this.prisma.repairTicket.findFirst({
      where: { AND: [scope, { id: near.ticketId }] },
      select: { id: true },
    });
    if (!visible) return [];
    const [named] = await this.name([near]);
    if (!named) return [];
    return [
      {
        ticketId: near.ticketId,
        repairNumber: named.repairNumber,
        issue: named.issue,
        daysAgo: near.closedAt ? daysBetween(near.closedAt, new Date()) : 0,
      },
    ];
  }

  /** The repair number and the issue's number on its ticket. */
  private async name(near: Near[]) {
    const out: { repairNumber: string; issue: number }[] = [];
    for (const n of near) {
      const ticket = await this.prisma.repairTicket.findUnique({
        where: { id: n.ticketId },
        select: {
          repairNumber: true,
          issues: { select: { id: true, createdAt: true } },
        },
      });
      if (ticket) {
        out.push({
          repairNumber: ticket.repairNumber,
          issue: issueNumber(ticket.issues, n.id),
        });
      }
    }
    return out;
  }
}
