import { invalidInput } from '../platform/errors.js';

/** Money is stored as whole cents; dates as UTC calendar days ('YYYY-MM-DD'). */

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function formatUsd(cents: number): string {
  return usd.format(cents / 100);
}

/**
 * Dollars from a tool argument to whole cents. Rejects fractions of a cent instead of rounding them away.
 * `cents / 100 === dollars` is exact for every two-decimal amount (IEEE division is correctly rounded), unlike a
 * tolerance check, which fails for large amounts.
 */
export function dollarsToCents(dollars: number): number {
  const cents = Math.round(dollars * 100);
  if (cents / 100 !== dollars) throw invalidInput('Amounts can have at most two decimal places.');
  return cents;
}

/** Escapes LIKE wildcards so a search for "50%" finds "50%" and not everything. */
export function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

export function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function todayUtc(now: Date = new Date()): string {
  return isoDay(now);
}

export function addDays(day: string, days: number): string {
  return isoDay(new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000));
}
