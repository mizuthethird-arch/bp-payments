/** The most a float can be: 10,000 euros. */
export const MAX_FLOAT_CENTS = 1_000_000;

/** The most counted cash can be: 1,000,000 euros. */
export const MAX_COUNTED_CENTS = 100_000_000;

/** The cash that should be in the till: the float plus the cash payments minus the cash refunds. */
export function expectedCashOf(parts: {
  float_cents: number;
  cash_cents: number;
  cash_refunded_cents: number;
}): number {
  return parts.float_cents + parts.cash_cents - parts.cash_refunded_cents;
}

/** Counted minus expected: negative is a shortage, positive an overage. */
export function differenceOf(counted: number, expected: number): number {
  return counted - expected;
}

/** A difference that is not zero cannot be closed without a note. */
export function needsNote(difference: number): boolean {
  return difference !== 0;
}
