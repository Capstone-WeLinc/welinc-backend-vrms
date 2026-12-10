import type { Prisma } from '@prisma/client';
import { enqueueDelivery } from './deliveries/enqueue-delivery';

// Spec 0029 (child 0005), AC-29: a repair that keeps coming back. Checked on every close, in the
// close's transaction, after the ticket row is Closed with its closedAt.

export type RepeatRule = { count: number; windowDays: number };

const DAY_MS = 86_400_000;

/** One closed ticket on the truck within the window, with the categories of its issues. */
export type ClosedInWindow = {
  id: string;
  repairNumber: string;
  closedAt: Date;
  categoryIds: string[];
};

/**
 * The categories of the closing ticket that reach the repeat count among the truck's closed
 * tickets in the window (the closing one included), each with its tickets oldest first.
 */
export function repeatCategories(
  closingCategoryIds: string[],
  closed: ClosedInWindow[],
  count: number,
): Map<string, ClosedInWindow[]> {
  const hits = new Map<string, ClosedInWindow[]>();
  for (const categoryId of new Set(closingCategoryIds)) {
    const tickets = closed
      .filter((t) => t.categoryIds.includes(categoryId))
      .sort((a, b) => a.closedAt.getTime() - b.closedAt.getTime());
    if (tickets.length >= count) hits.set(categoryId, tickets);
  }
  return hits;
}

/**
 * Marks the ticket a repeat repair when any of its categories reaches the count, and queues one
 * `REPEAT_REPAIR` to VMMS per category per window (an alert already sent within the window
 * stops a second). The alert carries no ticket, so a failed send never holds back the ticket's
 * own events. Answers whether the ticket is a repeat repair.
 */
export async function checkRepeatRepair(
  tx: Prisma.TransactionClient,
  ticketId: string,
  rule: RepeatRule,
  now: Date,
): Promise<boolean> {
  const ticket = await tx.repairTicket.findUniqueOrThrow({
    where: { id: ticketId },
    select: {
      vehicleId: true,
      vehicle: { select: { vmmsVehicleId: true } },
      issues: { select: { categoryId: true } },
    },
  });
  const categoryIds = ticket.issues
    .map((i) => i.categoryId)
    .filter((id): id is string => id !== null);
  if (categoryIds.length === 0) return false;

  const windowStart = new Date(now.getTime() - rule.windowDays * DAY_MS);
  const rows = await tx.repairTicket.findMany({
    where: {
      vehicleId: ticket.vehicleId,
      repairStatus: 'CLOSED',
      closedAt: { gte: windowStart },
      issues: { some: { categoryId: { in: categoryIds } } },
    },
    select: {
      id: true,
      repairNumber: true,
      closedAt: true,
      issues: { select: { categoryId: true } },
    },
  });
  const hits = repeatCategories(
    categoryIds,
    rows.map((r) => ({
      id: r.id,
      repairNumber: r.repairNumber,
      closedAt: r.closedAt ?? now,
      categoryIds: r.issues
        .map((i) => i.categoryId)
        .filter((id): id is string => id !== null),
    })),
    rule.count,
  );
  if (hits.size === 0) return false;

  await tx.repairTicket.update({
    where: { id: ticketId },
    data: { isRepeatRepair: true },
  });

  const vmmsVehicleId = ticket.vehicle.vmmsVehicleId;
  const names = new Map(
    (
      await tx.issueCategory.findMany({
        where: { id: { in: [...hits.keys()] } },
        select: { id: true, name: true },
      })
    ).map((c) => [c.id, c.name]),
  );
  for (const [categoryId, tickets] of hits) {
    const sent = await tx.repeatAlert.findFirst({
      where: {
        vehicleId: ticket.vehicleId,
        categoryId,
        sentAt: { gte: windowStart },
      },
      select: { id: true },
    });
    if (sent) continue;
    await tx.repeatAlert.create({
      data: {
        vehicleId: ticket.vehicleId,
        categoryId,
        repairTicketIds: tickets.map((t) => t.id),
        windowStart,
        sentAt: now,
      },
    });
    // A truck not linked to VMMS yet keeps its chip and its alert row, with nothing to send
    if (!vmmsVehicleId) continue;
    await enqueueDelivery(tx, {
      kind: 'REPEAT_REPAIR',
      payload: repeatRepairPayload({
        vmmsVehicleId,
        category: names.get(categoryId) ?? 'Uncategorized',
        repairTicketNumbers: tickets.map((t) => t.repairNumber),
        windowDays: rule.windowDays,
        occurredAt: now,
      }),
    });
  }
  return true;
}

/** The message VMMS gets (eventId is added by the outbox). */
export function repeatRepairPayload(input: {
  vmmsVehicleId: string;
  category: string;
  repairTicketNumbers: string[];
  windowDays: number;
  occurredAt: Date;
}): Record<string, unknown> {
  return {
    vmmsVehicleId: input.vmmsVehicleId,
    category: input.category,
    repairTicketNumbers: input.repairTicketNumbers,
    windowDays: input.windowDays,
    count: input.repairTicketNumbers.length,
    occurredAt: input.occurredAt.toISOString(),
  };
}

/** Spec 0048, AC-8: a mechanic who worked on the earlier ticket that came back. */
export type RecurringMechanic = { id: string; name: string };

/** Spec 0036, AC-14 (extended by spec 0048, AC-8): one category of a truck that meets the recurring rule. */
export type RecurringIssue = {
  categoryId: string;
  categoryName: string;
  count: number;
  lastTicketId: string;
  lastRepairNumber: string;
  lastClosedAt: Date;
  lastMechanics: RecurringMechanic[];
};

/** The truck's closed tickets in the window, with their issue categories, names and mechanics. */
type ClosedWithNames = {
  id: string;
  repairNumber: string;
  closedAt: Date | null;
  issues: { category: { id: string; name: string } | null }[];
  timeEntries?: { mechanic: RecurringMechanic }[];
  assignments?: { mechanic: RecurringMechanic }[];
};

function uniqueMechanics(
  rows: { mechanic: RecurringMechanic }[] | undefined,
): RecurringMechanic[] {
  if (!rows?.length) return [];
  const seen = new Set<string>();
  const out: RecurringMechanic[] = [];
  for (const row of rows) {
    if (seen.has(row.mechanic.id)) continue;
    seen.add(row.mechanic.id);
    out.push({ id: row.mechanic.id, name: row.mechanic.name });
  }
  return out;
}

/**
 * Spec 0036, AC-14: the categories of a truck's closed tickets in the window that reach the
 * repeat count, through repeatCategories() so the hint and the mark never count differently.
 * repeatCategories() doesn't filter by date, so the caller passes only tickets in the window.
 */
export function recurringIssuesOf(
  closed: ClosedWithNames[],
  count: number,
): RecurringIssue[] {
  const names = new Map<string, string>();
  const byTicketId = new Map<string, ClosedWithNames>();
  const inWindow: ClosedInWindow[] = closed.flatMap((t) => {
    if (!t.closedAt) return [];
    byTicketId.set(t.id, t);
    const categoryIds = t.issues.flatMap((i) => {
      if (!i.category) return [];
      names.set(i.category.id, i.category.name);
      return [i.category.id];
    });
    return [
      {
        id: t.id,
        repairNumber: t.repairNumber,
        closedAt: t.closedAt,
        categoryIds,
      },
    ];
  });
  const hits = repeatCategories([...names.keys()], inWindow, count);
  return [...hits]
    .map(([categoryId, tickets]) => {
      const last = tickets[tickets.length - 1];
      const source = byTicketId.get(last.id);
      const fromTime = uniqueMechanics(source?.timeEntries);
      const lastMechanics =
        fromTime.length > 0 ? fromTime : uniqueMechanics(source?.assignments);
      return {
        categoryId,
        categoryName: names.get(categoryId) ?? '',
        count: tickets.length,
        lastTicketId: last.id,
        lastRepairNumber: last.repairNumber,
        lastClosedAt: last.closedAt,
        lastMechanics,
      };
    })
    .sort(
      (a, b) =>
        b.count - a.count || a.categoryName.localeCompare(b.categoryName),
    );
}

/** Reads the truck's closed tickets in the window and answers its recurring categories. */
export async function vehicleRecurringIssues(
  db: Pick<Prisma.TransactionClient, 'repairTicket'>,
  vehicleId: string,
  rule: RepeatRule,
  now: Date,
): Promise<RecurringIssue[]> {
  const rows = await db.repairTicket.findMany({
    where: {
      vehicleId,
      repairStatus: 'CLOSED',
      closedAt: { gte: new Date(now.getTime() - rule.windowDays * DAY_MS) },
    },
    select: {
      id: true,
      repairNumber: true,
      closedAt: true,
      issues: { select: { category: { select: { id: true, name: true } } } },
      timeEntries: {
        where: { removedAt: null },
        orderBy: { startedAt: 'asc' },
        select: { mechanic: { select: { id: true, name: true } } },
      },
      assignments: {
        orderBy: { assignedAt: 'asc' },
        select: { mechanic: { select: { id: true, name: true } } },
      },
    },
  });
  return recurringIssuesOf(rows, rule.count);
}
