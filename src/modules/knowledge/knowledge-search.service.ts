import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';
import { SearchQueryDto } from './dto/search-query.dto';
import { readableTickets } from '../vrms/ticket-access';
import { editsKnowledge } from './knowledge-actor';
import { bucket, matchesModel, Truck } from './knowledge-applies';
import { buildTsquery } from './knowledge-query';
import {
  activeOnly,
  compareRows,
  loadRowFacts,
  RowFacts,
  rowView,
} from './knowledge-rows';
import { KNOWLEDGE_TUNING } from './knowledge.tuning';

// Spec 0044, AC-11 and AC-13: word search with synonyms and typo help. Works with the AI module
// off; spec 0042 merges its meaning rank in here.

const TYPO_BELOW = 5;

type Hit = { id: string; rank: number; highlight: string | null };

/** "[Brakes] Wear: squealing" searches as "Wear: squealing". */
const withoutSystem = (text: string) => text.replace(/^\[[^\]]*\]\s*/, '');

@Injectable()
export class KnowledgeSearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  async search(query: SearchQueryDto, ability: AppAbility) {
    const editor = editsKnowledge(ability);
    const q = query.q?.trim();
    if (!q && !query.issueId) {
      throw new BadRequestException('Send q or issueId.');
    }

    // The truck, for the Applies to order: the issue's ticket's, else the one named
    const readable = readableTickets(ability);
    const issue =
      query.issueId && readable
        ? await this.prisma.repairIssue.findFirst({
            where: { id: query.issueId, repairTicket: readable },
            select: {
              description: true,
              repairTicket: {
                select: {
                  vehicle: { select: { id: true, make: true, model: true } },
                },
              },
            },
          })
        : null;
    if (query.issueId && !issue) {
      throw new BadRequestException('That issue was not found.');
    }
    const truck: Truck | null =
      issue?.repairTicket.vehicle ??
      (query.vehicleId
        ? await this.prisma.vehicle.findUnique({
            where: { id: query.vehicleId },
            select: { id: true, make: true, model: true },
          })
        : null);

    const hits = await this.hits(
      q ?? withoutSystem(issue!.description),
      q ? 'typed' : 'issue',
    );
    const where: Prisma.KnowledgeEntryWhereInput = {
      id: { in: [...hits.keys()] },
      // Without knowledge.edit only Active guides, whatever view is sent
      ...(editor && query.view === 'drafts'
        ? { status: 'DRAFT' }
        : editor && query.view === 'inactive'
          ? { status: 'INACTIVE' }
          : activeOnly),
      ...(query.system ? { categoryId: query.system } : {}),
    };
    const sort = query.sort;
    const rows = (await loadRowFacts(this.prisma, this.settings, where, editor))
      .filter((r) => !query.model || matchesModel(r.applies, query.model))
      .filter((r) => query.view !== 'needs-review' || r.review.length > 0);

    const best = (a: RowFacts, b: RowFacts) =>
      hits.get(b.entry.id)!.rank - hits.get(a.entry.id)!.rank ||
      (b.headline ?? -1) - (a.headline ?? -1) ||
      b.uses - a.uses;
    const order = !sort || sort === 'best' ? best : compareRows(sort);
    rows.sort(
      (a, b) =>
        bucket(a.applies, truck) - bucket(b.applies, truck) || order(a, b),
    );

    const limit = query.limit ?? 20;
    const start = ((query.page ?? 1) - 1) * limit;
    return {
      data: rows.slice(start, start + limit).map((r) => ({
        ...rowView(r, editor),
        highlight: hits.get(r.entry.id)!.highlight,
        matchedBy: 'WORDS' as const,
        madeForTruck:
          truck !== null &&
          r.applies.pins.some((p) => !p.retired && p.vehicleId === truck.id),
      })),
      total: rows.length,
      meaning: false,
    };
  }

  /** Full text hits ranked 1 and up from their place, typo matches below every one of them. */
  private async hits(text: string, mode: 'typed' | 'issue') {
    const groups = await this.prisma.knowledgeSynonymGroup.findMany({
      select: { words: true },
    });
    const tsquery = buildTsquery(
      text,
      groups.map((g) => g.words),
      mode,
    );
    const found = new Map<string, Hit>();
    if (tsquery) {
      // The symptoms are escaped before the <mark>s go in
      const rows = await this.prisma.$queryRaw<Hit[]>(Prisma.sql`
        WITH query AS (SELECT ${tsquery} AS q)
        SELECT e.id,
               ts_rank_cd(e.search_vector, query.q, 32)::float8 AS rank,
               CASE WHEN to_tsvector('english', e.symptoms) @@ query.q THEN
                 ts_headline('english',
                   replace(replace(replace(e.symptoms, '&', '&amp;'), '<', '&lt;'), '>', '&gt;'),
                   query.q, 'StartSel=<mark>, StopSel=</mark>, HighlightAll=true')
               END AS highlight
          FROM knowledge_entries e, query
         WHERE e.search_vector @@ query.q`);
      for (const row of rows) {
        found.set(row.id, { ...row, rank: row.rank + 1 });
      }
    }
    if (found.size < TYPO_BELOW) {
      const rows = await this.prisma.$queryRaw<Hit[]>(Prisma.sql`
        SELECT e.id,
               word_similarity(${text}, e.name || ' ' || e.symptoms)::float8 AS rank,
               NULL AS highlight
          FROM knowledge_entries e
         WHERE word_similarity(${text}, e.name || ' ' || e.symptoms) >= ${KNOWLEDGE_TUNING.SEARCH_SIMILARITY}`);
      for (const row of rows) if (!found.has(row.id)) found.set(row.id, row);
    }
    return found;
  }

  /** GET /vrms/knowledge/trucks?q=: trucks that are not retired, for pinning a guide (AC-39). */
  async trucks(q: string | undefined) {
    const text = q?.trim();
    const rows = await this.prisma.vehicle.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        ...(text
          ? { plateNumber: { contains: text, mode: 'insensitive' as const } }
          : {}),
      },
      orderBy: { plateNumber: 'asc' },
      take: 20,
      select: { id: true, plateNumber: true, make: true, model: true },
    });
    return rows.map((v) => ({
      vehicleId: v.id,
      plate: v.plateNumber,
      model: [v.make, v.model].filter(Boolean).join(' '),
    }));
  }
}
