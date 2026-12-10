/**
 * Small helpers for hand-written SQL. Queries stay readable SQL; these only number the parameters and keep the
 * repeated fragments in one place.
 */

/** Collects WHERE conditions and their parameters; `param` returns the placeholder ($1, $2, ...) for a value. */
export function sqlFilter() {
  const params: unknown[] = [];
  const conditions: string[] = [];
  return {
    params,
    param(value: unknown): string {
      params.push(value);
      return `$${params.length}`;
    },
    where(condition: string): void {
      conditions.push(condition);
    },
    clause(): string {
      return conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    },
  };
}

/** A timestamptz column as an ISO 8601 UTC string, e.g. 2026-05-01T09:30:00Z. */
export const isoUtc = (column: string): string => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/**
 * A timestamptz column with its full (microsecond) precision, for cursors: a cursor rounded to the second would
 * skip rows that share that second.
 */
export const isoUtcExact = (column: string): string =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Today's date in UTC, whatever the session's time zone. */
export const TODAY_UTC = `(now() AT TIME ZONE 'UTC')::date`;
