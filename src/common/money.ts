/**
 * Money helpers. Amounts are plain JS numbers with at most two decimals
 * (see the `wallet` skill); rounding happens on every value we return or
 * compare so that binary floating point noise never reaches a client or
 * the database.
 */

/** Round to whole cents. */
export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Sum amounts without accumulating float noise (works in integer cents). */
export function sumMoney(values: number[]): number {
  const cents = values.reduce((acc, v) => acc + Math.round(v * 100), 0);
  return cents / 100;
}

/**
 * Validate a client-supplied amount: finite, strictly positive and with
 * at most two decimal places. Returns the normalised value or null.
 */
export function parseAmount(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  const rounded = roundMoney(raw);
  if (rounded !== raw) {
    return null;
  }
  return rounded;
}
