// Spec 0038, AC-6: the one rule for a ticket's total. In house parts and labour plus what the
// outside shops charged (closed shop jobs only). Each null counts as 0; the total is null only when
// all three are null. Every writer of totalCost goes through here.

type Money = number | string | { toString(): string } | null | undefined;

function num(value: Money): number | null {
  return value == null ? null : Number(value);
}

export function ticketTotal(
  partsCost: Money,
  laborCost: Money,
  outsourcedCost: Money,
): number | null {
  const parts = [num(partsCost), num(laborCost), num(outsourcedCost)];
  if (parts.every((p) => p == null)) return null;
  // Rounded to cents, so 0.1 + 0.2 never stores a long tail
  return (
    Math.round(parts.reduce<number>((sum, p) => sum + (p ?? 0), 0) * 100) / 100
  );
}
