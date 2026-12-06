/** Cosine similarity of two vectors (spec 0042, AC-16); 0 when either has no length. */
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** 0.8634 shows as 86 (AC-15: "Brake pad replacement, 86%"). */
export function percent(score: number): number {
  return Math.round(score * 100);
}

/**
 * The other issues on the unsaved form that the typed one matches at or above the floor, as their
 * 1 based numbers (AC-16: "Already listed: issue 1").
 */
export function alreadyListed(
  typed: number[],
  drafts: (number[] | null)[],
  floor: number,
): number[] {
  return drafts.flatMap((d, i) =>
    d && cosine(typed, d) >= floor ? [i + 1] : [],
  );
}

/** An issue's number on its ticket: its place by creation order, 1 based. */
export function issueNumber(
  issues: { id: string; createdAt: Date }[],
  id: string,
): number {
  const sorted = [...issues].sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
  );
  return sorted.findIndex((i) => i.id === id) + 1;
}

/** Whole days between two dates, rounded down, never negative. */
export function daysBetween(from: Date, to: Date): number {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / 86_400_000));
}
