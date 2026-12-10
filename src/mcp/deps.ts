import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  type ClientCapabilities,
  type RequestStateCodec,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { roleFromClaims, SCOPES, type Principal, type Role } from '../auth/principal.js';
import { identityFromAuthInfo } from '../auth/verifier.js';
import type { Db } from '../db/pool.js';
import { bindIdentity, findUserByEmail } from '../crm/users.js';
import { Confirmations } from '../platform/confirmation.js';
import { AppError, forbidden } from '../platform/errors.js';
import { deriveKey } from '../platform/signing.js';
import type { Logger } from '../logger.js';

/** What a pending elicitation carries between rounds (signed by the SDK codec; readable, so no secrets). */
export interface ConfirmState {
  tool: string;
  userId: number;
  subject: string;
  clientId: string;
  argsHash: string;
  version: number;
  /** Milliseconds since the epoch, for this server's own expiry check. */
  issuedAt: number;
  /** Links the audit rows of the preview and the apply. */
  correlationId: string;
}

/** How long a person has to answer a confirmation. The codec's own limit is longer, so this message is the one seen. */
export const CONFIRM_WINDOW_MS = 15 * 60_000;

/** Who is calling, as far as is known before the CRM user is looked up. Keys rate limits and refused-call audits. */
export interface CallerHint {
  /** Email from the token, or a stdio label. */
  actor: string;
  /** Identity-provider subject; null when there is no token. */
  subject: string | null;
  clientId: string;
}

export type ConfirmationMode = 'elicitation_only' | 'token_fallback';

export interface ServerDeps {
  db: Db;
  logger: Logger;
  limits: { readsPerMinute: number; writesPerMinute: number };
  confirmationMode: ConfirmationMode;
  confirmations: Confirmations;
  requestState: RequestStateCodec<ConfirmState>;
  resolvePrincipal: (ctx: ServerContext) => Promise<Principal>;
  callerHint: (ctx: ServerContext) => CallerHint;
}

export interface CommonOptions {
  db: Db;
  logger: Logger;
  signingSecret: string;
  readsPerMinute: number;
  writesPerMinute: number;
  confirmationMode: ConfirmationMode;
}

function common(options: CommonOptions) {
  return {
    db: options.db,
    logger: options.logger,
    limits: { readsPerMinute: options.readsPerMinute, writesPerMinute: options.writesPerMinute },
    confirmationMode: options.confirmationMode,
    confirmations: new Confirmations(options.signingSecret),
    requestState: createRequestStateCodec<ConfirmState>({
      key: new Uint8Array(deriveKey(options.signingSecret, 'request-state')),
      ttlSeconds: (2 * CONFIRM_WINDOW_MS) / 1000,
    }),
  };
}

/** The CRM role a verified token carries, if any. Used to decide what a person is shown. */
export function roleOf(ctx: { authInfo?: Parameters<typeof identityFromAuthInfo>[0] }): Role | undefined {
  const identity = identityFromAuthInfo(ctx.authInfo);
  return identity ? roleFromClaims(identity.roles) : undefined;
}

/**
 * HTTP: the bearer token was verified by middleware before the MCP layer runs. Here the verified email is matched
 * to an active CRM user, whose identity-provider account must be the one bound on first sign-in, and the role
 * comes from the token (the identity provider is the source of truth).
 */
export function httpDeps(options: CommonOptions): ServerDeps {
  return {
    ...common(options),
    async resolvePrincipal(ctx) {
      const authInfo = ctx.http?.authInfo;
      const identity = identityFromAuthInfo(authInfo);
      if (!authInfo || !identity) throw new AppError('no_crm_account', 'This request is not signed in.');
      const role = roleFromClaims(identity.roles);
      if (!role) throw new AppError('no_crm_account', 'Your account has no CRM role. Ask an admin for access.');
      const user = await findUserByEmail(options.db, identity.email);
      if (!user?.active) throw new AppError('no_crm_account', 'There is no active CRM user for your email address.');
      if (!(await bindIdentity(options.db, user, identity.subject))) {
        throw forbidden('This CRM user is linked to a different sign-in account. Ask an admin to check it.');
      }
      return {
        userId: user.id,
        email: user.email,
        name: user.name,
        role,
        scopes: new Set(authInfo.scopes),
        subject: identity.subject,
        clientId: authInfo.clientId,
      };
    },
    callerHint(ctx) {
      const authInfo = ctx.http?.authInfo;
      const identity = identityFromAuthInfo(authInfo);
      return {
        actor: identity?.email ?? 'anonymous',
        subject: identity?.subject ?? null,
        clientId: authInfo?.clientId ?? 'unknown',
      };
    },
  };
}

/**
 * stdio: no network, no tokens. The process runs as one configured CRM user, like a personal CLI. All scopes the
 * role allows are granted, because the person running the process is the person at the keyboard.
 */
export function stdioDeps(options: CommonOptions & { email: string; role: Role }): ServerDeps {
  let cached: Principal | undefined;
  const subject = `stdio:${options.email.toLowerCase()}`;
  return {
    ...common(options),
    async resolvePrincipal() {
      if (cached) return cached;
      const user = await findUserByEmail(options.db, options.email);
      if (!user?.active) throw new AppError('no_crm_account', `There is no active CRM user for ${options.email}.`);
      const scopes = new Set<string>([SCOPES.read]);
      if (options.role !== 'viewer') scopes.add(SCOPES.write);
      if (options.role === 'manager') scopes.add(SCOPES.audit);
      cached = {
        userId: user.id,
        email: user.email,
        name: user.name,
        role: options.role,
        scopes,
        subject,
        clientId: 'stdio',
      };
      return cached;
    },
    callerHint: () => ({ actor: options.email.toLowerCase(), subject, clientId: 'stdio' }),
  };
}

/**
 * True when the client can show the person a form (MCP form elicitation). A 2026-07-28 client says so on every
 * request; a 2025-era client said so once when it connected, which the server instance remembers.
 */
export function clientCanElicit(ctx: ServerContext, connected: ClientCapabilities | undefined): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = (envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined) ?? connected;
  const elicitation = capabilities?.elicitation;
  if (!elicitation) return false;
  // `{}` predates the form/url split and means form support.
  return Object.keys(elicitation).length === 0 || 'form' in elicitation;
}
