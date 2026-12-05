export type WordHit = { entryId: string; name: string };

/**
 * Finds Active guides by words, for hints while AI is unusable (spec 0042, AC-15). A seam of its
 * own: spec 0044's `/search` implements it, and until that is wired the default finds nothing.
 */
export abstract class GuideWordSearch {
  abstract search(text: string, limit: number): Promise<WordHit[]>;
}

export class NoGuideWordSearch extends GuideWordSearch {
  search(): Promise<WordHit[]> {
    return Promise.resolve([]);
  }
}
