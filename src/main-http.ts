import { createRemoteJWKSet } from 'jose';
import { createTokenVerifier } from './auth/verifier.js';
import { createRuntime, runMain } from './bootstrap.js';
import { loadHttpConfig, resourceUrl } from './config.js';
import { createApp } from './http/app.js';
import type { Logger } from './logger.js';
import { httpDeps } from './mcp/deps.js';

const SHUTDOWN_GRACE_MS = 10_000;

runMain(async () => {
  const config = loadHttpConfig();
  const runtime = createRuntime({ logLevel: config.LOG_LEVEL, databaseUrl: config.DATABASE_URL });
  const { logger, db } = runtime;

  const resource = resourceUrl(config);
  const jwksUrl = config.OIDC_JWKS_URL ?? (await discoverJwksUrl(config.OIDC_ISSUER, logger));
  const verifier = createTokenVerifier({
    issuer: config.OIDC_ISSUER,
    audience: resource.href,
    keys: createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: 5_000, cooldownDuration: 30_000 }),
    allowedClientIds: config.ALLOWED_CLIENT_IDS,
  });

  const { app, startDraining, close } = createApp({
    resource,
    issuer: config.OIDC_ISSUER,
    host: config.HOST,
    allowedHosts: config.ALLOWED_HOSTS,
    allowedOrigins: config.ALLOWED_ORIGINS,
    verifier,
    db,
    logger,
    deps: httpDeps({
      db,
      logger,
      signingSecret: config.SIGNING_SECRET,
      readsPerMinute: config.RATE_LIMIT_READS_PER_MINUTE,
      writesPerMinute: config.RATE_LIMIT_WRITES_PER_MINUTE,
      confirmationMode: config.CONFIRMATION_MODE,
    }),
  });

  const server = app.listen(config.PORT, config.HOST, () => {
    logger.info(
      { url: resource.href, issuer: config.OIDC_ISSUER, confirmation: config.CONFIRMATION_MODE },
      'CRM MCP server listening',
    );
  });

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    startDraining();
    setTimeout(() => {
      logger.error('shutdown took too long; exiting');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS).unref();
    // Stop taking new MCP work, let in-flight requests finish, close the listener, then the database.
    void close()
      .then(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => {
              resolve();
            });
          }),
      )
      .then(() => runtime.close())
      .then(
        () => process.exit(0),
        (error: unknown) => {
          logger.error({ err: error }, 'shutdown failed');
          process.exit(1);
        },
      );
  };
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
});

/** The issuer's jwks_uri from OIDC discovery, retried while the identity provider starts up. */
async function discoverJwksUrl(issuer: string, logger: Logger): Promise<string> {
  const url = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as { jwks_uri?: unknown };
      if (typeof body.jwks_uri !== 'string') throw new Error('no jwks_uri in discovery document');
      return body.jwks_uri;
    } catch (error) {
      if (attempt >= 20) throw new Error(`OIDC discovery at ${url} failed`, { cause: error });
      logger.warn({ attempt, err: error }, 'waiting for the identity provider');
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  }
}
