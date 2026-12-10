import { randomUUID } from 'node:crypto';
import { createMcpExpressApp, requireBearerAuth } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  OAuthError,
  type AuthInfo,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import type { Express, NextFunction, Request, Response } from 'express';
import { SCOPES } from '../auth/principal.js';
import type { Db } from '../db/pool.js';
import { requestContext, type Logger } from '../logger.js';
import { roleOf, type ServerDeps } from '../mcp/deps.js';
import { buildServer } from '../mcp/server.js';

export interface AppOptions {
  /** The protected resource (the MCP endpoint URL); tokens must name it in `aud`. */
  resource: URL;
  issuer: string;
  host: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  verifier: OAuthTokenVerifier;
  deps: ServerDeps;
  db: Db;
  logger: Logger;
}

export interface App {
  app: Express;
  /** Fails readiness so the load balancer stops sending new requests; in-flight ones finish. */
  startDraining: () => void;
  close: () => Promise<void>;
}

/**
 * The HTTP surface: one MCP endpoint behind bearer-token auth, the RFC 9728 metadata that tells clients where to
 * sign in, and health checks. The server keeps no sessions (MCP 2026-07-28 is stateless), so any number of
 * instances can sit behind a load balancer.
 */
export function createApp(options: AppOptions): App {
  const { resource, logger } = options;
  let draining = false;
  const app = createMcpExpressApp({
    host: options.host,
    allowedHosts: options.allowedHosts,
    allowedOrigins: options.allowedOrigins,
    jsonLimit: '256kb',
  });
  app.disable('x-powered-by');

  // Every request gets an id: it is in the X-Request-Id header, every log line and the audit row.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = randomUUID();
    const started = performance.now();
    res.set('X-Request-Id', requestId);
    res.on('finish', () => {
      requestContext.run({ requestId }, () => {
        logger.info(
          { method: req.method, path: req.path, status: res.statusCode, ms: Math.round(performance.now() - started) },
          'http request',
        );
      });
    });
    requestContext.run({ requestId }, next);
  });

  app.get('/healthz', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });
  app.get('/readyz', async (_req: Request, res: Response) => {
    if (draining) {
      res.status(503).json({ status: 'shutting down' });
      return;
    }
    try {
      await options.db.query('SELECT 1');
      res.json({ status: 'ready' });
    } catch (error) {
      logger.warn({ err: error }, 'readiness check failed');
      res.status(503).json({ status: 'database unavailable' });
    }
  });

  // RFC 9728 Protected Resource Metadata. Clients that get a 401 follow the WWW-Authenticate header here and learn
  // which authorization server to sign in with and which scopes exist.
  const metadataUrl = getOAuthProtectedResourceMetadataUrl(resource);
  const metadata = {
    resource: resource.href,
    authorization_servers: [options.issuer],
    scopes_supported: [SCOPES.read, SCOPES.write, SCOPES.audit],
    bearer_methods_supported: ['header'],
    resource_name: 'Acme CRM',
  };
  app.get(new URL(metadataUrl).pathname, (_req: Request, res: Response) => {
    res.set('Cache-Control', 'public, max-age=3600').json(metadata);
  });

  const handler = createMcpHandler((ctx) => buildServer(options.deps, roleOf(ctx)), {
    // One JSON body per request: confirmations use input_required rounds, not mid-call notifications, so nothing
    // is lost, and JSON is easier to proxy and log than SSE.
    responseMode: 'json',
    // The SDK's own notices go through the app's logger (the json-mode notice is expected, so it is debug level).
    logger: {
      debug: (...args: unknown[]) => {
        logger.debug({ sdk: args }, 'MCP SDK');
      },
      warn: (...args: unknown[]) => {
        const [message] = args;
        if (typeof message === 'string' && message.startsWith("responseMode: 'json'")) logger.debug(message);
        else logger.warn({ sdk: args }, 'MCP SDK warning');
      },
    },
    // 2025-era clients are served statelessly too: same tools, no sessions.
    legacy: 'stateless',
    onerror: (error) => {
      logger.error({ err: error }, 'MCP transport error');
    },
  });
  const node = toNodeHandler(handler);
  const auth = requireBearerAuth({
    verifier: loggingVerifier(options.verifier, logger),
    requiredScopes: [SCOPES.read],
    resourceMetadataUrl: metadataUrl,
    expectedResource: resource,
  });

  app.all('/mcp', auth, requireCrmRole(logger), (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(node(req, res, req.body)).catch(next);
  });

  // Anything that escapes a handler: log it, answer 500 without details.
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    logger.error({ err: error }, 'unhandled request error');
    if (!res.headersSent) res.status(500).json({ error: 'server_error', error_description: 'Internal server error' });
  });

  return {
    app,
    startDraining: () => {
      draining = true;
    },
    close: () => handler.close(),
  };
}

/** Logs why a token was refused (never the token itself) and every verification outage. */
function loggingVerifier(verifier: OAuthTokenVerifier, logger: Logger): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      try {
        return await verifier.verifyAccessToken(token);
      } catch (error) {
        if (error instanceof OAuthError) logger.info({ reason: error.message }, 'token refused');
        else logger.error({ err: error }, 'token verification unavailable');
        throw error;
      }
    },
  };
}

/**
 * A valid token for a person with no CRM role gets a 403 before any MCP work: they can do nothing here, and
 * stopping them at the door keeps them from reaching the database at all.
 */
function requireCrmRole(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authInfo = (req as Request & { auth?: AuthInfo }).auth;
    if (roleOf({ authInfo })) {
      next();
      return;
    }
    logger.info({ clientId: authInfo?.clientId }, 'no CRM role');
    res.status(403).json({ error: 'access_denied', error_description: 'Your account has no CRM role.' });
  };
}
