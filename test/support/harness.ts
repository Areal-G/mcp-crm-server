import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTokenVerifier } from '../../src/auth/verifier.js';
import { createApp } from '../../src/http/app.js';
import { createLogger } from '../../src/logger.js';
import { httpDeps, type ConfirmationMode } from '../../src/mcp/deps.js';
import { createTestDatabase } from './database.js';
import { createTestIssuer, ISSUER, type TokenClaims } from './tokens.js';

export const PEOPLE = {
  manager: { email: 'maya@acme.test', roles: ['crm-manager'], scope: 'openid crm:read crm:write crm:audit' },
  leo: { email: 'leo@acme.test', roles: ['crm-rep'], scope: 'openid crm:read crm:write' },
  ava: { email: 'ava@acme.test', roles: ['crm-rep'], scope: 'openid crm:read crm:write' },
  viewer: { email: 'nina@acme.test', roles: ['crm-viewer'], scope: 'openid crm:read' },
  outsider: { email: 'eve@outsider.test', roles: ['crm-rep'], scope: 'openid crm:read crm:write' },
} satisfies Record<string, TokenClaims>;

export type Answer = 'accept' | 'decline' | 'cancel';
export type Elicitation = Answer | ((message: string) => Answer | Promise<Answer>);

export interface HarnessOptions {
  readsPerMinute?: number;
  writesPerMinute?: number;
  confirmationMode?: ConfirmationMode;
}

/** One HTTP exchange seen by a recording client. */
export interface Exchange {
  headers: Record<string, string>;
  body: Record<string, any>;
  status: number;
  response: string;
}

export const SIGNING_SECRET = 'test-signing-secret-3f9a1c7e5b2d8f4a6c0e9b1d';

/**
 * The real HTTP app (Express, bearer auth, MCP handler) on a random local port, backed by a fresh Postgres
 * database, with tokens signed by a local test issuer instead of Keycloak.
 */
export async function startHarness(options: HarnessOptions = {}) {
  const database = await createTestDatabase();
  const issuer = await createTestIssuer();
  const logger = createLogger(process.env.TEST_LOG_LEVEL ?? 'silent');
  // The resource URL must name the listening port, so listen first and attach the app once the port is known.
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;

  const resource = new URL(`http://localhost:${port}/mcp`);
  const { app, close } = createApp({
    resource,
    issuer: ISSUER,
    host: '127.0.0.1',
    allowedHosts: ['localhost', '127.0.0.1'],
    allowedOrigins: ['localhost', '127.0.0.1'],
    verifier: createTokenVerifier({ issuer: ISSUER, audience: resource.href, keys: issuer.keys }),
    db: database.appDb,
    logger,
    deps: httpDeps({
      db: database.appDb,
      logger,
      signingSecret: SIGNING_SECRET,
      readsPerMinute: options.readsPerMinute ?? 10_000,
      writesPerMinute: options.writesPerMinute ?? 10_000,
      confirmationMode: options.confirmationMode ?? 'elicitation_only',
    }),
  });
  server.on('request', app);

  const clients: Client[] = [];

  const token = (claims: TokenClaims): Promise<string> => issuer.sign({ aud: resource.href, ...claims });

  /**
   * An MCP client signed in as `claims`. With `elicitation`, it can show confirmations and answers this way.
   * With `exchanges`, every HTTP request and response it makes is recorded there (for replay tests).
   */
  async function connect(claims: TokenClaims, elicitation?: Elicitation, exchanges?: Exchange[]): Promise<Client> {
    const client = new Client(
      { name: 'test-client', version: '1.0.0' },
      {
        // Negotiate MCP 2026-07-28 the way current hosts do (server/discover), not the 2025 initialize handshake.
        versionNegotiation: { mode: 'auto' },
        ...(elicitation ? { capabilities: { elicitation: { form: {} } } } : {}),
      },
    );
    if (elicitation) {
      client.setRequestHandler('elicitation/create', async (request) => {
        const message = 'message' in request.params ? request.params.message : '';
        const action = typeof elicitation === 'function' ? await elicitation(message) : elicitation;
        return action === 'accept' ? { action, content: { confirm: true } } : { action };
      });
    }
    const recordingFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const response = await fetch(input, init);
      if (exchanges && typeof init?.body === 'string') {
        const text = await response.clone().text();
        exchanges.push({
          headers: Object.fromEntries(new Headers(init.headers).entries()),
          body: JSON.parse(init.body) as Record<string, any>,
          status: response.status,
          response: text,
        });
      }
      return response;
    };
    const transport = new StreamableHTTPClientTransport(resource, {
      requestInit: { headers: { Authorization: `Bearer ${await token(claims)}` } },
      fetch: recordingFetch,
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  }

  /** The per-request envelope MCP 2026-07-28 clients put in params._meta. */
  const envelope = (capabilities: object = {}) => ({
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'raw-test-client', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': capabilities,
  });

  /** A raw POST to the MCP endpoint, for tests that need to see or forge the wire. */
  function post(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(resource, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  return {
    url: resource.href,
    port,
    /** Owner connection, for setup and inspection. */
    db: database.db,
    /** The limited connection the server itself uses. */
    appDb: database.appDb,
    ownerUrl: database.ownerUrl,
    databaseName: database.name,
    issuer,
    token,
    connect,
    post,
    envelope,
    async close() {
      await Promise.allSettled(clients.map((client) => client.close()));
      await close();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await database.drop();
    },
  };
}

export type Harness = Awaited<ReturnType<typeof startHarness>>;

/** structuredContent of a successful tool result, typed loosely for assertions. */
export function data(result: unknown): Record<string, any> {
  const {
    structuredContent,
    isError: failed,
    content,
  } = result as {
    structuredContent?: Record<string, any>;
    isError?: boolean;
    content?: { text?: string }[];
  };
  if (failed || !structuredContent) throw new Error(`Expected a successful result, got: ${content?.[0]?.text}`);
  return structuredContent;
}

export function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

/** The code, message and details of a tool error ("[code] message" then a JSON line). */
export function err(result: unknown): { code: string; message: string } & Record<string, any> {
  if (!isError(result)) throw new Error(`Expected a tool error, got: ${JSON.stringify(result)}`);
  const text = (result as { content: { text: string }[] }).content[0]?.text ?? '';
  const newline = text.lastIndexOf('\n');
  const first = text.slice(0, newline);
  const match = /^\[(\w+)\] ([\s\S]*)$/.exec(first);
  if (!match) throw new Error(`Malformed tool error: ${text}`);
  const details = (JSON.parse(text.slice(newline + 1)) as { error: Record<string, unknown> }).error;
  return { ...details, code: match[1] ?? '', message: match[2] ?? '' };
}

/** Either a tool error or a refused request (the tool is not offered, or the token lacks a scope). */
export async function refused(call: Promise<unknown>): Promise<string> {
  try {
    const result = await call;
    return isError(result) ? `tool:${err(result).code}` : 'allowed';
  } catch (error) {
    return `request:${(error as Error).message}`;
  }
}
