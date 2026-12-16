import { Prisma, type PrismaClient } from '@prisma/client';
import { PART_LIST } from '../lookups/lookup-lists';
import { LOOKUP_NAME_MAX } from '../lookups/lookup-name';
import { linkUnlinkedParts } from './part-link';

// Spec 0051, AC-15: start the Parts list from history. Every unlinked part text used on at least
// 2 tickets (cost lines and hold parts), shown with its most used spelling. A dry run changes
// nothing; `apply` creates each as a `part` value (one CREATE change by System) and links its rows
// (AC-14). Names over 100 characters are skipped and listed. Safe to run twice.

export const MIN_TICKETS = 2;
const SORT_STEP = 10;

export type HistoryName = { key: string; name: string; tickets: number };

export type HistoryResult = {
  found: HistoryName[];
  created: HistoryName[];
  tooLong: HistoryName[];
  /** On the list already, retired: a retired value links nothing, so it stays as it is. */
  retired: HistoryName[];
  linked: number;
};

type Db = Pick<PrismaClient, '$queryRaw' | '$transaction'>;

/** The unlinked text keys used on at least 2 tickets, most used spelling first by count. */
export function unlinkedNamesSql(minTickets: number): Prisma.Sql {
  return Prisma.sql`
    WITH lines AS (
      SELECT rp.repair_ticket_id AS ticket_id, rp.description AS text
      FROM repair_parts rp
      WHERE rp.part_id IS NULL
      UNION ALL
      SELECT h.repair_ticket_id, hp.name
      FROM ticket_hold_parts hp
      JOIN ticket_holds h ON h.id = hp.hold_id
      WHERE hp.part_id IS NULL
    ),
    keyed AS (
      SELECT ticket_id, btrim(text) AS text, lower(btrim(text)) AS key
      FROM lines
      WHERE btrim(text) <> ''
    )
    SELECT
      k.key,
      (SELECT x.text FROM keyed x WHERE x.key = k.key
        GROUP BY x.text ORDER BY COUNT(*) DESC, x.text ASC LIMIT 1) AS name,
      COUNT(DISTINCT k.ticket_id)::int AS tickets
    FROM keyed k
    GROUP BY k.key
    HAVING COUNT(DISTINCT k.ticket_id) >= ${minTickets}
    ORDER BY tickets DESC, k.key ASC`;
}

export async function partsFromHistory(
  db: Db,
  apply: boolean,
): Promise<HistoryResult> {
  const found = await db.$queryRaw<HistoryName[]>(
    unlinkedNamesSql(MIN_TICKETS),
  );
  const tooLong = found.filter((n) => n.name.length > LOOKUP_NAME_MAX);
  const fits = found.filter((n) => n.name.length <= LOOKUP_NAME_MAX);
  if (!apply) {
    return { found, created: [], tooLong, retired: [], linked: 0 };
  }

  return db.$transaction(async (tx) => {
    const existing = await tx.lookupValue.findMany({
      where: { list: PART_LIST, nameKey: { in: fits.map((n) => n.key) } },
      select: { id: true, nameKey: true, isActive: true },
    });
    const byKey = new Map(existing.map((v) => [v.nameKey, v]));
    const top = await tx.lookupValue.aggregate({
      _max: { sortOrder: true },
      where: { list: PART_LIST },
    });
    let sortOrder = top._max.sortOrder ?? 0;
    const created: HistoryName[] = [];
    const retired: HistoryName[] = [];
    let linked = 0;

    for (const n of fits) {
      const value = byKey.get(n.key);
      if (value && !value.isActive) {
        retired.push(n);
        continue;
      }
      let id = value?.id;
      if (!id) {
        sortOrder += SORT_STEP;
        const made = await tx.lookupValue.create({
          data: { list: PART_LIST, name: n.name, nameKey: n.key, sortOrder },
          select: { id: true },
        });
        await tx.lookupValueChange.create({
          data: {
            lookupValueId: made.id,
            action: 'CREATE',
            before: Prisma.JsonNull,
            after: { name: n.name, isActive: true },
            actorName: 'System',
          },
        });
        id = made.id;
        created.push(n);
      }
      linked += await linkUnlinkedParts(tx, { id, nameKey: n.key });
    }
    return { found, created, tooLong, retired, linked };
  });
}
