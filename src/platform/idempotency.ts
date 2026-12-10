import type { Queryable } from '../db/pool.js';
import { AppError, PG, pgCode } from './errors.js';
import { canonicalJson, sha256 } from './signing.js';

/**
 * Idempotent writes. A write called again with the same key returns the first result instead of writing twice.
 * The key is stored in the same transaction as the write, so either both happen or neither, and keys are per user:
 * one person's key never returns another person's result. A key reused for different arguments is an error, never
 * a silent replay of the wrong result.
 */

/**
 * What a key is bound to: the tool and its arguments. The idempotency key itself and a confirmation token are
 * left out, so a confirmed retry matches the preview it confirmed.
 */
export function requestHash(tool: string, args: Record<string, unknown>): string {
  const { idempotency_key: _key, confirmation_token: _token, ...rest } = args;
  return sha256(canonicalJson({ tool, args: rest }));
}

export async function findIdempotent(
  db: Queryable,
  userId: number,
  key: string,
  hash: string,
): Promise<{ response: unknown } | undefined> {
  const { rows } = await db.query<{ request_hash: string; response: unknown }>(
    'SELECT request_hash, response FROM idempotency_keys WHERE user_id = $1 AND key = $2',
    [userId, key],
  );
  const row = rows[0];
  if (!row) return undefined;
  if (row.request_hash !== hash) {
    throw new AppError(
      'idempotency_mismatch',
      'This idempotency_key was already used for a different request. Use a new key for a new change.',
    );
  }
  return { response: row.response };
}

/**
 * Stores the key with the write's result, inside the write's transaction. Throws IdempotencyRace when another
 * request stored the same key first; the caller rolls back and replays that request's result.
 */
export async function storeIdempotent(
  db: Queryable,
  entry: { userId: number; key: string; tool: string; hash: string; response: unknown },
): Promise<void> {
  try {
    await db.query(
      `INSERT INTO idempotency_keys (user_id, key, tool, request_hash, response) VALUES ($1, $2, $3, $4, $5)`,
      [entry.userId, entry.key, entry.tool, entry.hash, JSON.stringify(entry.response)],
    );
  } catch (error) {
    if (pgCode(error) === PG.uniqueViolation) throw new IdempotencyRace();
    throw error;
  }
}

/** Two requests with the same key ran at once; the loser rolls back and replays the winner's result. */
export class IdempotencyRace extends Error {
  constructor() {
    super('idempotency race');
    this.name = 'IdempotencyRace';
  }
}
