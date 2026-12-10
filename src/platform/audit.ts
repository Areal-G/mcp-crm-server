import type { Queryable } from '../db/pool.js';
import { isoUtc, sqlFilter } from '../db/sql.js';
import { sha256 } from './signing.js';

/** Outcomes recorded in the audit log; the database CHECK constraint lists the same values. */
export const AUDIT_OUTCOMES = [
  'ok',
  'error',
  'denied',
  'rate_limited',
  'confirmation_requested',
  'cancelled',
  'replayed',
] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export interface AuditEntry {
  requestId: string;
  userId: number | null;
  /** Email of the CRM user, or of the token when no CRM user matched. */
  actor: string;
  /** Subject at the identity provider (`sub`), when there was a token. */
  idpSubject: string | null;
  clientId: string;
  /** Tool name, or `resource:<uri>` for resource reads. */
  operation: string;
  arguments: Record<string, unknown>;
  outcome: AuditOutcome;
  error?: string | undefined;
  /** Links the rounds of one confirmed change (preview, confirmation, apply). */
  correlationId?: string | undefined;
  durationMs: number;
}

export async function writeAudit(db: Queryable, entry: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (request_id, user_id, actor, idp_subject, client_id, operation, arguments, outcome, error,
                            correlation_id, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      entry.requestId,
      entry.userId,
      entry.actor.slice(0, 254),
      entry.idpSubject?.slice(0, 254) ?? null,
      entry.clientId.slice(0, 254),
      entry.operation,
      JSON.stringify(redactArguments(entry.arguments)),
      entry.outcome,
      entry.error?.slice(0, 500) ?? null,
      entry.correlationId ?? null,
      Math.max(0, Math.round(entry.durationMs)),
    ],
  );
}

/** Free text people write. The log keeps its length and a fingerprint, not the words. */
const FREE_TEXT = new Set(['body', 'subject', 'lost_reason', 'name']);
const MAX_STORED_JSON = 4_000;

/**
 * What the append-only log may keep of a call's arguments. It can never be edited, so it holds no secrets and as
 * little personal data as the investigation needs: confirmation tokens are dropped, free text becomes length and
 * hash (enough to match it against the record), other strings are capped.
 */
export function redactArguments(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === 'confirmation_token') out[key] = typeof value === 'string' ? '[redacted]' : value;
    else if (FREE_TEXT.has(key) && typeof value === 'string') {
      out[key] = { chars: value.length, sha256: sha256(value).slice(0, 16) };
    } else if (typeof value === 'string') out[key] = value.slice(0, 254);
    else out[key] = value;
  }
  return JSON.stringify(out).length > MAX_STORED_JSON ? { _too_large: true, keys: Object.keys(out) } : out;
}

export interface AuditEvent {
  id: number;
  occurred_at: string;
  who: string;
  client: string;
  operation: string;
  arguments: Record<string, unknown>;
  outcome: AuditOutcome;
  error: string | null;
  correlation_id: string | null;
  duration_ms: number;
}

export async function recentAudit(
  db: Queryable,
  filter: {
    userId?: number | undefined;
    operation?: string | undefined;
    outcome?: AuditOutcome | undefined;
    limit: number;
  },
): Promise<{ events: AuditEvent[] }> {
  const q = sqlFilter();
  if (filter.userId !== undefined) q.where(`a.user_id = ${q.param(filter.userId)}`);
  if (filter.operation) q.where(`a.operation = ${q.param(filter.operation)}`);
  if (filter.outcome) q.where(`a.outcome = ${q.param(filter.outcome)}`);
  const { rows } = await db.query<AuditEvent>(
    `SELECT a.id, ${isoUtc('a.occurred_at')} AS occurred_at, a.actor AS who, a.client_id AS client, a.operation,
            a.arguments, a.outcome, a.error, a.correlation_id, a.duration_ms
       FROM audit_log a
      ${q.clause()}
      ORDER BY a.occurred_at DESC, a.id DESC
      LIMIT ${q.param(filter.limit)}`,
    q.params,
  );
  return { events: rows };
}
