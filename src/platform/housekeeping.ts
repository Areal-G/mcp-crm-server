import type { Queryable } from '../db/pool.js';

/**
 * Drops rows nothing reads any more. Runs every few minutes on every instance; the deletes are idempotent.
 * The audit log is never touched here: retention for it is a decision for whoever owns the data (see the runbook).
 */
export async function purgeExpired(db: Queryable): Promise<void> {
  await db.query(`DELETE FROM rate_limit_windows WHERE window_start < now() - interval '1 hour'`);
  await db.query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'`);
  // Used confirmation ids must outlive the tokens (5 minutes); a day is plenty.
  await db.query(`DELETE FROM used_confirmations WHERE used_at < now() - interval '1 day'`);
}
