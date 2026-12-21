import { BadRequestException } from '@nestjs/common';

// Spec 0038, AC-6: the one rule for a ticket's total. In house parts and labour plus what the
// outside shops charged (closed shop jobs only). Each null counts as 0; the total is null only when
// all three are null. Every writer of totalCost goes through here.

/** The most a Decimal(10, 2) money column holds, so more is refused with a 400, not a 500. */
export const MAX_AMOUNT = 99_999_999.99;
/** What a cost over MAX_AMOUNT is told, in place of the field's code name. */
export const AMOUNT_TOO_BIG = 'Enter 99,999,999.99 or less.';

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
  const total =
    Math.round(parts.reduce<number>((sum, p) => sum + (p ?? 0), 0) * 100) / 100;
  // Amounts that each fit can still add up past the column
  if (total > MAX_AMOUNT) {
    throw new BadRequestException(
      "A ticket's costs can't be more than PHP 99,999,999.99 in total.",
    );
  }
  return total;
}
