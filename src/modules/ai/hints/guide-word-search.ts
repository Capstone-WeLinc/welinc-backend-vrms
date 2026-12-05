import { Injectable } from '@nestjs/common';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { KnowledgeSearchService } from '../../knowledge/knowledge-search.service';

export type WordHit = { entryId: string; name: string };

/**
 * Finds Active guides by words, for hints while AI is unusable (spec 0042, AC-15). A seam of its
 * own so the hints service is tested on fakes.
 */
export abstract class GuideWordSearch {
  abstract search(
    text: string,
    limit: number,
    ability: AppAbility,
  ): Promise<WordHit[]>;
}

/** Spec 0044's /search in typed mode (its q is 100 characters at most). */
@Injectable()
export class KnowledgeGuideWordSearch extends GuideWordSearch {
  constructor(private readonly searching: KnowledgeSearchService) {
    super();
  }

  async search(
    text: string,
    limit: number,
    ability: AppAbility,
  ): Promise<WordHit[]> {
    const { data } = await this.searching.search(
      { q: text.slice(0, 100), limit },
      ability,
    );
    return data.map((row) => ({ entryId: row.id, name: row.name }));
  }
}
