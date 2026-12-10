import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Runs against the docker-compose stack: real Keycloak tokens, the built server image, Postgres.
 * Needs E2E_MCP_URL, E2E_TOKEN_URL, E2E_PASSWORD and E2E_DATABASE_URL (see .github/workflows/ci.yml); skipped
 * without them.
 */
const env = {
  mcpUrl: process.env.E2E_MCP_URL ?? '',
  tokenUrl: process.env.E2E_TOKEN_URL ?? '',
  password: process.env.E2E_PASSWORD ?? '',
  databaseUrl: process.env.E2E_DATABASE_URL ?? '',
};
const configured = Object.values(env).every(Boolean);

async function keycloakToken(username: string, scope: string): Promise<string> {
  const response = await fetch(env.tokenUrl, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'crm-dev-cli',
      username,
      password: env.password,
      scope,
    }),
  });
  if (!response.ok) throw new Error(`token request failed: ${response.status} ${await response.text()}`);
  return ((await response.json()) as { access_token: string }).access_token;
}

const clients: Client[] = [];
async function connect(username: string, scope: string, confirm?: 'accept' | 'decline'): Promise<Client> {
  const client = new Client(
    { name: 'e2e', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' }, ...(confirm ? { capabilities: { elicitation: { form: {} } } } : {}) },
  );
  if (confirm) {
    client.setRequestHandler('elicitation/create', () =>
      confirm === 'accept' ? { action: 'accept', content: { confirm: true } } : { action: 'decline' },
    );
  }
  const token = await keycloakToken(username, scope);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(env.mcpUrl), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  clients.push(client);
  return client;
}

afterAll(async () => {
  await Promise.allSettled(clients.map((client) => client.close()));
});

const structured = (result: unknown): Record<string, any> => {
  const { structuredContent, isError, content } = result as {
    structuredContent?: Record<string, any>;
    isError?: boolean;
    content?: { text?: string }[];
  };
  if (isError || !structuredContent) throw new Error(`Expected a result, got: ${content?.[0]?.text}`);
  return structuredContent;
};

describe.skipIf(!configured)('HTTP with real Keycloak tokens', () => {
  it('points a client without a token to Keycloak (RFC 9728)', async () => {
    const response = await fetch(env.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(401);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(response.headers.get('www-authenticate') ?? '')?.[1];
    expect(metadataUrl).toBe('http://localhost:3000/.well-known/oauth-protected-resource/mcp');
    const metadata = (await (await fetch(new URL('/.well-known/oauth-protected-resource/mcp', env.mcpUrl))).json()) as {
      authorization_servers: string[];
    };
    expect(metadata.authorization_servers).toEqual(['http://localhost:8080/realms/acme']);
  });

  it('serves a rep their own pipeline', async () => {
    const leo = await connect('leo', 'openid crm:write');
    const result = structured(await leo.callTool({ name: 'list_deals', arguments: { owner: 'me', limit: 50 } }));
    expect(result.deals.length).toBeGreaterThan(0);
    for (const deal of result.deals as { owner: { email: string } }[]) expect(deal.owner.email).toBe('leo@acme.test');
  });

  it('confirms a deal change through elicitation, then shows it in the audit log', async () => {
    const leo = await connect('leo', 'openid crm:write', 'accept');
    const deals = structured(await leo.callTool({ name: 'list_deals', arguments: { owner: 'me', limit: 1 } }));
    const deal = (deals.deals as { id: number; amount_usd: number }[])[0];
    if (!deal) throw new Error('Leo has no open deals in the demo data.');
    const updated = structured(
      await leo.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, amount_usd: deal.amount_usd + 1 } }),
    );
    expect(updated).toMatchObject({ status: 'updated', deal: { id: deal.id, amount_usd: deal.amount_usd + 1 } });

    const maya = await connect('maya', 'openid crm:audit');
    const events = structured(
      await maya.callTool({
        name: 'recent_audit_events',
        arguments: { user_email: 'leo@acme.test', operation: 'update_deal', limit: 5 },
      }),
    ).events as { outcome: string; correlation_id: string | null }[];
    const [ok, asked] = events;
    expect(ok?.outcome).toBe('ok');
    expect(asked?.outcome).toBe('confirmation_requested');
    expect(ok?.correlation_id).toBe(asked?.correlation_id);
  });

  it('asks for crm:write before a write when the token only has crm:read, even for a manager', async () => {
    const maya = await connect('maya', 'openid');
    const deals = structured(await maya.callTool({ name: 'list_deals', arguments: { limit: 1 } }));
    await expect(
      maya.callTool({ name: 'log_activity', arguments: { deal_id: deals.deals[0].id, kind: 'note', subject: 'x' } }),
    ).rejects.toThrow();
  });

  it('shows viewers no write tools, and turns away people without a CRM role', async () => {
    const nina = await connect('nina', 'openid crm:write');
    const names = (await nina.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('list_deals');
    expect(names).not.toContain('update_deal');
    await expect(connect('eve', 'openid')).rejects.toThrow();
  });
});

describe.skipIf(!configured)('stdio (local mode)', () => {
  it('runs as the configured user over stdin/stdout', async () => {
    const client = new Client({ name: 'e2e-stdio', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(
      new StdioClientTransport({
        command: 'node',
        args: ['--import', 'tsx', 'src/main-stdio.ts'],
        env: {
          PATH: process.env.PATH ?? '',
          DATABASE_URL: env.databaseUrl,
          SIGNING_SECRET: 'e2e-stdio-signing-secret-3f9a1c7e5b2d8f4a6c0e',
          CRM_STDIO_USER_EMAIL: 'ava@acme.test',
          CRM_STDIO_ROLE: 'rep',
          LOG_LEVEL: 'warn',
        },
        stderr: 'ignore',
      }),
    );
    clients.push(client);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toHaveLength(14);
    expect(names).not.toContain('recent_audit_events');
    const tasks = structured(await client.callTool({ name: 'list_tasks', arguments: {} }));
    for (const task of tasks.tasks as { assignee: { email: string } }[])
      expect(task.assignee.email).toBe('ava@acme.test');
  });
});
