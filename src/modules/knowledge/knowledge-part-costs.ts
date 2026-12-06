import { Prisma } from '@prisma/client';

// Spec 0044 AC-23: the usual unit cost of a part line is the median unit cost of the ticket parts
// that came from that line on tickets closed in the last 12 months, once `minSamples` exist;
// otherwise the line's estimated unit cost; otherwise none.

export async function loadUsualUnitCosts(
  db: Prisma.TransactionClient,
  lines: { id: string; estimatedUnitCost: number | null }[],
  minSamples: number,
  now = new Date(),
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>(
    lines.map((l) => [l.id, l.estimatedUnitCost]),
  );
  if (lines.length === 0) return out;
  const since = new Date(now.getTime() - 365 * 86_400_000);
  const rows = await db.$queryRaw<
    Array<{ id: string; median: number; samples: number }>
  >(Prisma.sql`
    SELECT p.knowledge_entry_part_id AS id,
           (percentile_cont(0.5) WITHIN GROUP (ORDER BY p.unit_cost))::float8 AS median,
           count(*)::int AS samples
      FROM repair_parts p
      JOIN repair_tickets t ON t.id = p.repair_ticket_id
     WHERE p.knowledge_entry_part_id = ANY(${lines.map((l) => l.id)}::uuid[])
       AND t.repair_status = 'CLOSED' AND t.closed_at >= ${since}
     GROUP BY p.knowledge_entry_part_id`);
  for (const r of rows) {
    if (r.samples >= minSamples)
      out.set(r.id, Math.round(r.median * 100) / 100);
  }
  return out;
}
