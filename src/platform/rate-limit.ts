import type { Queryable } from '../db/pool.js';
import { AppError } from './errors.js';

export type RateBucket = 'read' | 'write';

/**
 * Fixed one-minute windows in Postgres, so the limit holds across every server instance. One statement per call:
 * the upsert both counts the hit and returns the new total.
 *
 * The key is the caller's identity at the identity provider (`sub`), not the CRM user, so callers that turn out
 * to have no CRM account are limited too.
 */
export async function hitRateLimit(db: Queryable, key: string, bucket: RateBucket, limit: number): Promise<void> {
  const { rows } = await db.query<{ hits: number; retry_after: number }>(
    `INSERT INTO rate_limit_windows (caller, bucket, window_start, hits)
     VALUES ($1, $2, date_trunc('minute', now()), 1)
     ON CONFLICT (caller, bucket, window_start) DO UPDATE SET hits = rate_limit_windows.hits + 1
     RETURNING hits, ceil(extract(epoch FROM (window_start + interval '1 minute' - now())))::int AS retry_after`,
    [key, bucket],
  );
  const row = rows[0];
  if (row && row.hits > limit) {
    const retryAfter = Math.max(1, row.retry_after);
    throw new AppError(
      'rate_limited',
      `Too many ${bucket === 'write' ? 'changes' : 'requests'} in a minute (limit ${limit}). Try again in ${retryAfter} s.`,
      { retry_after_seconds: retryAfter, limit },
    );
  }
}
