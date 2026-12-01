import { BadRequestException } from '@nestjs/common';

// Spec 0036, AC-8 to AC-12: one truck's history, its tickets and (for full readers) its
// availability changes in one dated list. Both sources are keyset paged and merged in memory
// under one cursor on (at desc, kind, id desc), a ticket before a change at the same instant.

export type HistoryKind = 'ticket' | 'change';
export type HistoryCursor = { at: Date; kind: HistoryKind; id: string };

const KIND_RANK: Record<HistoryKind, number> = { ticket: 0, change: 1 };
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeHistoryCursor(item: HistoryCursor): string {
  return Buffer.from(
    `${item.at.toISOString()}|${item.kind}|${item.id}`,
    'utf8',
  ).toString('base64url');
}

export function decodeHistoryCursor(cursor: string): HistoryCursor {
  const [iso, kind, id, extra] = Buffer.from(cursor, 'base64url')
    .toString('utf8')
    .split('|');
  const at = new Date(iso ?? '');
  if (
    extra !== undefined ||
    (kind !== 'ticket' && kind !== 'change') ||
    !id ||
    !UUID_RE.test(id) ||
    Number.isNaN(at.getTime())
  ) {
    throw new BadRequestException('Invalid cursor');
  }
  return { at, kind, id };
}

/**
 * The rows of one source that come after the cursor, as a where on (createdAt, id). Rows of the
 * cursor's own kind at the same instant need a smaller id; a ticket cursor lets every change at
 * its instant through, a change cursor lets no ticket at its instant through.
 */
export function afterCursor(source: HistoryKind, cursor: HistoryCursor) {
  const older = { createdAt: { lt: cursor.at } };
  if (source === cursor.kind)
    return { OR: [older, { createdAt: cursor.at, id: { lt: cursor.id } }] };
  if (KIND_RANK[source] > KIND_RANK[cursor.kind])
    return { createdAt: { lte: cursor.at } };
  return older;
}

/** Newest first; at the same instant a ticket before a change, then the larger id first. */
export function compareHistory(a: HistoryCursor, b: HistoryCursor): number {
  return (
    b.at.getTime() - a.at.getTime() ||
    KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
    (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}

/**
 * One page from the two sources, each already read with `limit + 1` rows after the cursor.
 * The merged list keeps the first `limit`; a next cursor exists when anything is left over.
 */
export function mergeHistory<T extends HistoryCursor>(
  sources: T[][],
  limit: number,
): { page: T[]; nextCursor: string | null } {
  const all = sources.flat().sort(compareHistory);
  const page = all.slice(0, limit);
  const last = page[page.length - 1];
  return {
    page,
    nextCursor: all.length > limit && last ? encodeHistoryCursor(last) : null,
  };
}
