import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PART_LIST } from '../lookups/lookup-lists';
import { lookupNameKey } from '../lookups/lookup-name';

// Spec 0051, AC-11 and AC-16: the one part key rule. A line linked to the Parts list is the list
// value (`p:<partId>`); an unlinked line is its trimmed, lowercased text (`t:<text key>`). The
// write helper, the list hook, the script, the seed and every count use it.

export const PART_NOT_LISTED = 'Pick a part from the list, or type it';

/** AC-16: the text key of an unlinked line, the same rule as a lookup value's `nameKey`. */
export function partTextKey(text: string): string {
  return lookupNameKey(text);
}

/** AC-16: a line's group key. */
export function partKey(partId: string | null, text: string): string {
  return partId ? `p:${partId}` : `t:${partTextKey(text)}`;
}

/** The SQL twin of `partKey`, over a table alias with `part_id` and a text column. */
export function partKeySql(partId: Prisma.Sql, text: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`CASE WHEN ${partId} IS NOT NULL THEN 'p:' || ${partId}::text
    ELSE 't:' || lower(btrim(${text})) END`;
}

/** Case and spaces only: "front  brake PAD set " is "Front brake pad set". */
function sameName(a: string, b: string): boolean {
  const fold = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
  return fold(a) === fold(b);
}

export type PartLineIn = { partId?: string | null; text: string };
export type PartLineOut = { partId: string | null; text: string };

type LinkClient = Pick<Prisma.TransactionClient, 'lookupValue'>;

/**
 * AC-11: resolves the Parts list link of every part line about to be written.
 * - A line that sends `partId` must name an active `part` value, or one in `kept` (the value a
 *   line of the same ticket already had, kept while it was retired); else 400 VALIDATION_FAILED.
 *   Its text becomes the list name when it was left empty or differs only in case and spaces.
 * - A line with no `partId` links to the active `part` value whose `nameKey` equals its text key,
 *   else stays unlinked. No fuzzy matching.
 */
export async function resolvePartLinks(
  tx: LinkClient,
  lines: readonly PartLineIn[],
  kept: ReadonlySet<string> = new Set(),
): Promise<PartLineOut[]> {
  if (lines.length === 0) return [];
  const picked = [
    ...new Set(lines.flatMap((l) => (l.partId ? [l.partId] : []))),
  ];
  const keys = [
    ...new Set(lines.filter((l) => !l.partId).map((l) => partTextKey(l.text))),
  ].filter((k) => k.length > 0);
  if (picked.length === 0 && keys.length === 0) {
    return lines.map((l) => ({ partId: null, text: l.text }));
  }

  const values = await tx.lookupValue.findMany({
    where: {
      list: PART_LIST,
      OR: [
        ...(picked.length > 0 ? [{ id: { in: picked } }] : []),
        ...(keys.length > 0 ? [{ nameKey: { in: keys }, isActive: true }] : []),
      ],
    },
    select: { id: true, name: true, nameKey: true, isActive: true },
  });
  const byId = new Map(values.map((v) => [v.id, v]));
  const byKey = new Map(
    values.filter((v) => v.isActive).map((v) => [v.nameKey, v]),
  );

  return lines.map((line) => {
    if (line.partId) {
      const value = byId.get(line.partId);
      if (!value || (!value.isActive && !kept.has(value.id))) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'VALIDATION_FAILED',
          message: [PART_NOT_LISTED],
          fields: { partId: PART_NOT_LISTED },
        });
      }
      const text =
        line.text.trim() === '' || sameName(line.text, value.name)
          ? value.name
          : line.text;
      return { partId: value.id, text };
    }
    const value = byKey.get(partTextKey(line.text));
    return { partId: value?.id ?? null, text: line.text };
  });
}

type ListHookClient = Pick<Prisma.TransactionClient, '$executeRaw'>;

/**
 * AC-14: when a `part` value is created, renamed or brought back, links every unlinked part line
 * whose text key equals the value's `nameKey`. Linked rows never move. Returns the rows linked.
 */
export async function linkUnlinkedParts(
  tx: ListHookClient,
  value: { id: string; nameKey: string },
): Promise<number> {
  const repairs = await tx.$executeRaw`
    UPDATE repair_parts SET part_id = ${value.id}::uuid
    WHERE part_id IS NULL AND lower(btrim(description)) = ${value.nameKey}`;
  const holds = await tx.$executeRaw`
    UPDATE ticket_hold_parts SET part_id = ${value.id}::uuid
    WHERE part_id IS NULL AND lower(btrim(name)) = ${value.nameKey}`;
  return repairs + holds;
}
