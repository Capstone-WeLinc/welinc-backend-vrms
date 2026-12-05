import { createHash } from 'node:crypto';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { SettingsService } from '../../../settings/settings.service';
import { PrismaService } from '../../../shared/prisma.service';
import { KnowledgeSearchService } from '../../knowledge/knowledge-search.service';
import { AiGateway } from '../ai-gateway.service';
import { embeddingText, vectorLiteral } from '../embedding.service';

/** Spec 0042, AC-18: how long a typed text's embedding is kept. */
export const CACHE_MS = 10 * 60_000;
const TOP = 50;

/**
 * The meaning list of spec 0044's /search (AC-18): guides at or above `ai.similar_floor` for the
 * typed text (embedded once, cached by text hash) or for an issue (its stored embedding, no
 * provider call). Null when AI is unusable, so the search stays words only.
 */
@Injectable()
export class MeaningSearchService implements OnModuleInit {
  private readonly cache = new Map<
    string,
    { vector: number[]; expires: number }
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly ai: AiGateway,
    private readonly searching: KnowledgeSearchService,
  ) {}

  onModuleInit() {
    this.searching.useMeaning((input) => this.guides(input));
  }

  async guides(input: {
    text: string | null;
    issueId: string | null;
  }): Promise<string[] | null> {
    if (!this.ai.enabled || (await this.ai.pausedUntil())) return null;
    const floor = this.settings.get('ai.similar_floor') / 100;
    const model = this.ai.embedModel;
    if (input.issueId && !input.text) {
      const rows = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT k.id::text AS id
        FROM issue_embeddings q
        JOIN knowledge_entry_embeddings e ON e.model = q.model
        JOIN knowledge_entries k ON k.id = e.entry_id
        WHERE q.issue_id = ${input.issueId}::uuid AND q.model = ${model}
          AND 1 - (e.embedding <=> q.embedding) >= ${floor}
        ORDER BY e.embedding <=> q.embedding
        LIMIT ${TOP}`;
      return rows.map((r) => r.id);
    }
    const vector = await this.vectorOf(input.text ?? '');
    if (!vector) return null;
    const literal = vectorLiteral(vector);
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT k.id::text AS id
      FROM knowledge_entry_embeddings e
      JOIN knowledge_entries k ON k.id = e.entry_id
      WHERE e.model = ${model}
        AND 1 - (e.embedding <=> ${literal}::vector) >= ${floor}
      ORDER BY e.embedding <=> ${literal}::vector
      LIMIT ${TOP}`;
    return rows.map((r) => r.id);
  }

  /** The typed text's embedding, from the cache for 10 minutes; null when the call fails. */
  private async vectorOf(text: string): Promise<number[] | null> {
    const clean = embeddingText(text);
    const key = `${this.ai.embedModel}:${createHash('sha256').update(clean).digest('hex')}`;
    const now = Date.now();
    const hit = this.cache.get(key);
    if (hit && hit.expires > now) return hit.vector;
    try {
      const [vector] = await this.ai.embed(
        { feature: 'SEARCH', trigger: 'MANUAL', userId: null },
        [clean],
        'RETRIEVAL_QUERY',
      );
      for (const [k, v] of this.cache)
        if (v.expires <= now) this.cache.delete(k);
      this.cache.set(key, { vector, expires: now + CACHE_MS });
      return vector;
    } catch {
      return null;
    }
  }
}
