import { randomUUID } from 'node:crypto';
import * as z from 'zod';
import type { Queryable } from '../db/pool.js';
import { AppError, PG, pgCode } from './errors.js';
import { base64url, canonicalJson, deriveKey, hmac, safeEqual, sha256 } from './signing.js';

/**
 * Two-step confirmation for clients that cannot ask the person themselves (no elicitation support). Off unless
 * CONFIRMATION_MODE=token_fallback.
 *
 * Step 1: the tool returns a preview and a token. Step 2: the client calls the same tool with the same arguments
 * plus the token. The token is signed, expires after a few minutes, works once, and is bound to the person, the
 * OAuth client and sign-in that asked for it, the tool, the exact arguments and the record version it previewed.
 * So the change applied is exactly the change shown, and it cannot be replayed, moved to another client, or applied
 * on top of someone else's newer edit.
 *
 * What it cannot prove is that a human looked at the preview: the model holds the token and could send step 2 by
 * itself. That is why elicitation is the default and this mode is opt-in.
 */

export const CONFIRMATION_TTL_SECONDS = 300;

const Claims = z.object({
  jti: z.uuid(),
  uid: z.number().int().positive(),
  /** OAuth client and identity-provider subject of the session that previewed the change. */
  cid: z.string(),
  sub: z.string(),
  tool: z.string(),
  args: z.string().length(64),
  ver: z.number().int().positive(),
  exp: z.number().int(),
});
export type ConfirmationClaims = z.infer<typeof Claims>;

export interface ConfirmationBinding {
  userId: number;
  clientId: string;
  subject: string;
  tool: string;
  args: Record<string, unknown>;
}

/** Hash of the arguments a confirmation covers: everything except the token itself and the idempotency key. */
export function argumentsHash(args: Record<string, unknown>): string {
  const { confirmation_token: _token, idempotency_key: _key, ...rest } = args;
  return sha256(canonicalJson(rest));
}

export class Confirmations {
  private readonly key: Buffer;

  constructor(
    secret: string,
    private readonly now: () => number = Date.now,
  ) {
    this.key = deriveKey(secret, 'confirmation');
  }

  issue(binding: ConfirmationBinding & { version: number }): { token: string; id: string; expiresAt: Date } {
    const exp = Math.floor(this.now() / 1000) + CONFIRMATION_TTL_SECONDS;
    const claims: ConfirmationClaims = {
      jti: randomUUID(),
      uid: binding.userId,
      cid: binding.clientId,
      sub: binding.subject,
      tool: binding.tool,
      args: argumentsHash(binding.args),
      ver: binding.version,
      exp,
    };
    const body = base64url.encode(JSON.stringify(claims));
    return {
      token: `${body}.${base64url.encode(hmac(this.key, body))}`,
      id: claims.jti,
      expiresAt: new Date(exp * 1000),
    };
  }

  /** Checks signature, expiry and binding. Returns the claims, including the record version that was previewed. */
  verify(token: string, expected: ConfirmationBinding): ConfirmationClaims {
    const invalid = (reason: string): AppError =>
      new AppError(
        'confirmation_invalid',
        `${reason} Call the tool again without confirmation_token for a new preview.`,
      );
    const [body, signature, extra] = token.split('.');
    if (!body || !signature || extra !== undefined) throw invalid('The confirmation token is malformed.');
    if (!safeEqual(hmac(this.key, body), base64url.decode(signature))) {
      throw invalid('The confirmation token is not valid.');
    }
    let claims: ConfirmationClaims;
    try {
      claims = Claims.parse(JSON.parse(base64url.decode(body).toString('utf8')));
    } catch {
      throw invalid('The confirmation token is malformed.');
    }
    if (claims.exp * 1000 <= this.now()) throw invalid('The confirmation token has expired.');
    if (claims.uid !== expected.userId || claims.sub !== expected.subject) {
      throw invalid('The confirmation token belongs to someone else.');
    }
    if (claims.cid !== expected.clientId) throw invalid('The confirmation token was issued to another app.');
    if (claims.tool !== expected.tool) throw invalid('The confirmation token is for a different tool.');
    if (claims.args !== argumentsHash(expected.args)) {
      throw invalid('The arguments differ from the ones that were previewed.');
    }
    return claims;
  }

  /** Fails fast with a clear message when the token was already used (consume() still enforces it atomically). */
  async assertUnused(db: Queryable, claims: ConfirmationClaims): Promise<void> {
    const { rowCount } = await db.query('SELECT 1 FROM used_confirmations WHERE token_id = $1', [claims.jti]);
    if (rowCount) throw new AppError('confirmation_invalid', 'This confirmation token was already used.');
  }

  /** Marks the token used. Call inside the transaction that applies the change, so a failed change frees it. */
  async consume(db: Queryable, claims: ConfirmationClaims): Promise<void> {
    try {
      await db.query('INSERT INTO used_confirmations (token_id, user_id) VALUES ($1, $2)', [claims.jti, claims.uid]);
    } catch (error) {
      if (pgCode(error) === PG.uniqueViolation) {
        throw new AppError('confirmation_invalid', 'This confirmation token was already used.');
      }
      throw error;
    }
  }
}
