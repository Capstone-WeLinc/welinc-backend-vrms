import type { EntryContent, PartLine } from './knowledge-content';

// Spec 0044, AC-18: one version against the live one. "From" is the old version, "to" the current.

export type ListChange = {
  type: 'same' | 'added' | 'removed' | 'reworded';
  from: string | null;
  to: string | null;
};

const same = (v: string): ListChange => ({ type: 'same', from: v, to: v });

/**
 * Steps in the new order. Equal texts line up on their longest common run; between two of them,
 * an old and a new line pair up as reworded, and the rest read removed or added.
 */
export function diffSteps(from: string[], to: string[]): ListChange[] {
  const n = from.length;
  const m = to.length;
  const lcs = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] =
        from[i] === to[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  const out: ListChange[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => {
    const pairs = Math.max(removed.length, added.length);
    for (let k = 0; k < pairs; k++) {
      const a = removed[k] ?? null;
      const b = added[k] ?? null;
      const type = a === null ? 'added' : b === null ? 'removed' : 'reworded';
      out.push({ type, from: a, to: b });
    }
    removed = [];
    added = [];
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && from[i] === to[j]) {
      flush();
      out.push(same(from[i]));
      i++;
      j++;
    } else if (j >= m || (i < n && lcs[i + 1][j] >= lcs[i][j + 1])) {
      removed.push(from[i++]);
    } else {
      added.push(to[j++]);
    }
  }
  flush();
  return out;
}

const partText = (p: PartLine) =>
  `${p.name} x${p.quantity}${p.partNumber ? ` (${p.partNumber})` : ''}`;

/** Part lines are matched by their stable id. */
export function diffParts(from: PartLine[], to: PartLine[]): ListChange[] {
  const old = new Map(from.map((p) => [p.id, partText(p)]));
  const rows = to.map((p): ListChange => {
    const before = old.get(p.id);
    old.delete(p.id);
    const after = partText(p);
    if (before === undefined) return { type: 'added', from: null, to: after };
    return before === after
      ? same(after)
      : { type: 'reworded', from: before, to: after };
  });
  return [
    ...rows,
    ...[...old.values()].map((v): ListChange => ({
      type: 'removed',
      from: v,
      to: null,
    })),
  ];
}

export function diffContent(from: EntryContent, to: EntryContent) {
  return {
    steps: diffSteps(from.steps, to.steps),
    parts: diffParts(from.parts, to.parts),
  };
}
