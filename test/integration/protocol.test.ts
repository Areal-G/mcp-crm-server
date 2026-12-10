import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../../src/db/pool.js';
import { data, err, isError, PEOPLE, refused, startHarness, type Harness } from '../support/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
const READ_TOOLS = [
  'search_companies',
  'get_company',
  'search_contacts',
  'list_deals',
  'get_deal',
  'list_activities',
  'list_tasks',
  'pipeline_summary',
  'list_team_members',
];
const WRITE_TOOLS = ['create_deal', 'log_activity', 'create_task', 'complete_task', 'update_deal'];

async function latestAudit(where: string, params: unknown[] = []) {
  const { rows } = await h.db.query(
    `SELECT outcome, user_id, actor, idp_subject, client_id, operation, error FROM audit_log
      WHERE ${where} ORDER BY id DESC LIMIT 1`,
    params,
  );
  return rows[0] as Record<string, unknown> | undefined;
}

describe('HTTP authorization (OAuth 2.1 resource server)', () => {
  it('answers 401 with a pointer to the protected resource metadata when no token is sent', async () => {
    const response = await h.post(listTools);
    expect(response.status).toBe(401);
    const challenge = response.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('Bearer');
    expect(challenge).toContain(
      `resource_metadata="http://localhost:${h.port}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('serves RFC 9728 metadata naming the authorization server and scopes', async () => {
    const response = await fetch(`http://localhost:${h.port}/.well-known/oauth-protected-resource/mcp`);
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.resource).toBe(h.url);
    expect(metadata.authorization_servers).toEqual(['https://login.test/realms/acme']);
    expect(metadata.scopes_supported).toEqual(['crm:read', 'crm:write', 'crm:audit']);
  });

  it.each([
    ['a token for another API (wrong audience)', { aud: 'https://other-api.test/' }],
    ['a token from another issuer', { iss: 'https://evil.test/realms/acme' }],
    ['an expired token', { expiresIn: Math.floor(Date.now() / 1000) - 120 }],
    ['a token without a verified email', { emailVerified: false }],
    ['an ID token instead of an access token', { typ: 'ID' }],
  ])('rejects %s with 401', async (_label, overrides) => {
    const token = await h.issuer.sign({ ...PEOPLE.leo, aud: h.url, ...overrides });
    const response = await h.post(listTools, { authorization: `Bearer ${token}` });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('invalid_token');
  });

  it('rejects a token signed by an unknown key', async () => {
    const { generateKeyPair } = await import('jose');
    const { privateKey } = await generateKeyPair('RS256');
    const token = await h.issuer.sign({ ...PEOPLE.leo, aud: h.url }, privateKey);
    expect((await h.post(listTools, { authorization: `Bearer ${token}` })).status).toBe(401);
  });

  it('rejects an unsigned (alg: none) token', async () => {
    const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const token = `${encode({ alg: 'none' })}.${encode({
      iss: 'https://login.test/realms/acme',
      aud: h.url,
      sub: 'x',
      typ: 'Bearer',
      azp: 'test-client',
      exp: now + 600,
      email: 'maya@acme.test',
      email_verified: true,
      realm_access: { roles: ['crm-manager'] },
      scope: 'crm:read crm:write crm:audit',
    })}.`;
    expect((await h.post(listTools, { authorization: `Bearer ${token}` })).status).toBe(401);
  });

  it('answers 403 insufficient_scope when the token lacks crm:read', async () => {
    const token = await h.token({ ...PEOPLE.leo, scope: 'openid profile' });
    const response = await h.post(listTools, { authorization: `Bearer ${token}` });
    expect(response.status).toBe(403);
    expect(response.headers.get('www-authenticate')).toContain('insufficient_scope');
  });

  it('stops a valid token with no CRM role at the door (403), before any MCP work', async () => {
    const token = await h.token({ email: 'contractor@acme.test', roles: ['offline_access'], scope: 'openid crm:read' });
    const response = await h.post(listTools, { authorization: `Bearer ${token}` });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'access_denied' });
  });

  it('refuses requests for a Host it does not serve (DNS rebinding protection)', async () => {
    // fetch() will not send a forged Host header, so this uses node:http directly.
    const { request } = await import('node:http');
    const token = await h.token(PEOPLE.leo);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: h.port,
          path: '/mcp',
          method: 'POST',
          headers: {
            host: 'attacker.example',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${token}`,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(listTools));
    });
    expect(status).toBe(403);
  });

  it('refuses browser requests from an origin it does not trust', async () => {
    const token = await h.token(PEOPLE.leo);
    const response = await h.post(listTools, { authorization: `Bearer ${token}`, origin: 'https://evil.example' });
    expect(response.status).toBe(403);
  });
});

describe('who is calling', () => {
  it('binds a CRM user to the first sign-in account and refuses another account with the same email', async () => {
    const first = await h.connect({ ...PEOPLE.ava, sub: 'kc-ava-original' });
    expect(isError(await first.callTool({ name: 'list_team_members', arguments: {} }))).toBe(false);
    const { rows } = await h.db.query(`SELECT idp_subject FROM users WHERE email = 'ava@acme.test'`);
    expect(rows[0]).toEqual({ idp_subject: 'kc-ava-original' });

    const impostor = await h.connect({ ...PEOPLE.ava, sub: 'kc-someone-else' });
    const result = await impostor.callTool({ name: 'list_team_members', arguments: {} });
    expect(err(result).code).toBe('forbidden');
    expect(err(result).message).toContain('different sign-in account');
    expect(await latestAudit(`idp_subject = 'kc-someone-else'`)).toMatchObject({ outcome: 'denied', user_id: null });
  });

  it('refuses a person with a CRM role but no CRM account, and records the refusal', async () => {
    const client = await h.connect(PEOPLE.outsider);
    const result = await client.callTool({ name: 'search_companies', arguments: {} });
    expect(err(result).code).toBe('no_crm_account');
    expect(await latestAudit(`actor = 'eve@outsider.test'`)).toMatchObject({
      outcome: 'denied',
      user_id: null,
      idp_subject: 'sub-eve@outsider.test',
      client_id: 'test-client',
      operation: 'search_companies',
    });
  });

  it('refuses a CRM user who was deactivated', async () => {
    const email = 'nina@acme.test';
    await h.db.query('UPDATE users SET active = false WHERE email = $1', [email]);
    try {
      const client = await h.connect(PEOPLE.viewer);
      expect(err(await client.callTool({ name: 'pipeline_summary', arguments: {} })).code).toBe('no_crm_account');
      expect(await latestAudit(`actor = 'nina@acme.test'`)).toMatchObject({ outcome: 'denied', user_id: null });
    } finally {
      await h.db.query('UPDATE users SET active = true WHERE email = $1', [email]);
    }
  });
});

describe('MCP surface', () => {
  it('lists only the tools a role can use, in a fixed order, with schemas and honest annotations', async () => {
    const names = async (person: (typeof PEOPLE)[keyof typeof PEOPLE]) =>
      (await (await h.connect(person)).listTools()).tools.map((tool) => tool.name);
    expect(await names(PEOPLE.viewer)).toEqual(READ_TOOLS);
    expect(await names(PEOPLE.leo)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(await names(PEOPLE.manager)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, 'recent_audit_events']);

    const { tools } = await (await h.connect(PEOPLE.manager)).listTools();
    for (const tool of tools) {
      expect(tool.description?.length).toBeGreaterThan(30);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.outputSchema?.type).toBe('object');
    }
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    expect(byName.search_companies?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(byName.update_deal?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.log_activity?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.complete_task?.annotations).toMatchObject({ idempotentHint: true });
  });

  it('returns the same tools/list twice (deterministic)', async () => {
    const client = await h.connect(PEOPLE.viewer);
    const first = await client.listTools();
    const second = await client.listTools();
    expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
  });

  it('asks for crm:write with a 403 scope challenge (step-up) before running a write tool', async () => {
    const token = await h.token({ ...PEOPLE.leo, scope: 'openid crm:read' });
    const response = await h.post(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'complete_task', arguments: { task_id: 1 }, _meta: h.envelope() },
      },
      { authorization: `Bearer ${token}`, 'mcp-method': 'tools/call', 'mcp-name': 'complete_task' },
    );
    expect(response.status).toBe(403);
    const challenge = response.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('insufficient_scope');
    expect(challenge).toContain('crm:write');
    expect(challenge).toContain('resource_metadata=');
  });

  it('asks a manager without crm:audit for that scope before showing the audit log', async () => {
    const manager = await h.connect({ ...PEOPLE.manager, scope: 'openid crm:read crm:write' });
    expect(await refused(manager.callTool({ name: 'recent_audit_events', arguments: {} }))).toMatch(/^request:/);
    const token = await h.token({ ...PEOPLE.manager, scope: 'openid crm:read crm:write' });
    const response = await h.post(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'recent_audit_events', arguments: {}, _meta: h.envelope() },
      },
      { authorization: `Bearer ${token}`, 'mcp-method': 'tools/call', 'mcp-name': 'recent_audit_events' },
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('www-authenticate')).toContain('crm:audit');
  });

  it('serves the pipeline stages resource, and audits the read', async () => {
    const client = await h.connect(PEOPLE.viewer);
    const result = await client.readResource({ uri: 'crm://pipeline/stages' });
    const content = result.contents[0] as { text: string };
    const { stages } = JSON.parse(content.text) as { stages: { stage: string; probability: number }[] };
    expect(stages.map((stage) => stage.stage)).toEqual(['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost']);
    expect(stages.find((stage) => stage.stage === 'proposal')?.probability).toBe(0.5);
    expect(await latestAudit(`operation = 'resource:crm://pipeline/stages'`)).toMatchObject({
      outcome: 'ok',
      actor: 'nina@acme.test',
    });
  });

  it('refuses resources and prompts to people without a CRM account', async () => {
    const outsider = await h.connect(PEOPLE.outsider);
    await expect(outsider.readResource({ uri: 'crm://pipeline/stages' })).rejects.toThrow(/no_crm_account/);
    await expect(outsider.getPrompt({ name: 'weekly_pipeline_review', arguments: {} })).rejects.toThrow(
      /no_crm_account/,
    );
  });

  it('fills the review prompt with the person and the dates, so the model does not guess them', async () => {
    const client = await h.connect(PEOPLE.leo);
    const prompt = await client.getPrompt({ name: 'weekly_pipeline_review', arguments: { owner: 'me' } });
    const text = (prompt.messages[0]?.content as { text: string }).text;
    const today = new Date().toISOString().slice(0, 10);
    expect(text).toContain('Leo Park (leo@acme.test)');
    expect(text).toContain(`Today is ${today}`);
    expect(text).toContain('pipeline_summary with owner "leo@acme.test"');
    expect(text).toContain('assignee "leo@acme.test" and overdue_only true');
    expect(text).toContain('Do not change any data');
    const team = await client.getPrompt({ name: 'weekly_pipeline_review', arguments: {} });
    expect((team.messages[0]?.content as { text: string }).text).toContain('assignee "all"');
  });

  it('turns invalid arguments into a tool error the model can read, not a crash', async () => {
    const client = await h.connect(PEOPLE.leo);
    const result = await client.callTool({ name: 'get_deal', arguments: { deal_id: 'seven' } });
    expect(isError(result)).toBe(true);
  });

  it('writes errors as "[code] message" with a hint, and a JSON line, without structured content', async () => {
    const client = await h.connect(PEOPLE.leo);
    const result = await client.callTool({ name: 'get_deal', arguments: { deal_id: 999_999 } });
    expect(isError(result)).toBe(true);
    expect((result as { structuredContent?: unknown }).structuredContent).toBeUndefined();
    const error = err(result);
    expect(error).toMatchObject({ code: 'not_found', what: 'Deal', id: 999_999 });
    expect(error.message).toBe('Deal 999999 does not exist. Find deal ids with list_deals or get_company.');
  });
});

describe('database role', () => {
  it('runs the server as crm_app, which cannot delete CRM data or rewrite the audit log', async () => {
    const { rows } = await h.appDb.query<{ user: string }>('SELECT current_user AS user');
    expect(rows[0]?.user).toBe('crm_app');
    await expect(h.appDb.query('DELETE FROM deals WHERE id = 1')).rejects.toThrow(/permission denied/);
    await expect(h.appDb.query('DELETE FROM activities')).rejects.toThrow(/permission denied/);
    await expect(h.appDb.query(`UPDATE audit_log SET outcome = 'ok'`)).rejects.toThrow(/permission denied/);
    await expect(h.appDb.query('DROP TABLE deals')).rejects.toThrow(/must be owner/);
    await expect(h.appDb.query(`UPDATE users SET email = 'x@acme.test' WHERE id = 1`)).rejects.toThrow(
      /permission denied/,
    );
  });

  it('works in UTC whatever the database default time zone is', async () => {
    await h.db.query(`ALTER DATABASE ${h.databaseName} SET timezone = 'Pacific/Kiritimati'`);
    const pool = createPool(h.ownerUrl);
    try {
      const { rows } = await pool.query<{ TimeZone: string }>('SHOW TimeZone');
      expect(rows[0]?.TimeZone).toBe('UTC');
    } finally {
      await pool.end();
      await h.db.query(`ALTER DATABASE ${h.databaseName} RESET timezone`);
    }
  });
});

describe('reads that return many rows', () => {
  it('get_company says how many contacts and deals exist beyond what it shows', async () => {
    const client = await h.connect(PEOPLE.viewer);
    const { rows } = await h.db.query<{ id: number }>('SELECT id FROM companies ORDER BY id LIMIT 1');
    const companyId = rows[0]?.id ?? 0;
    const result = data(await client.callTool({ name: 'get_company', arguments: { company_id: companyId } }));
    const counts = await h.db.query<{ contacts: number; deals: number }>(
      `SELECT (SELECT count(*) FROM contacts WHERE company_id = $1)::int AS contacts,
              (SELECT count(*) FROM deals WHERE company_id = $1)::int AS deals`,
      [companyId],
    );
    expect(result.contacts_total).toBe(counts.rows[0]?.contacts);
    expect(result.deals_total).toBe(counts.rows[0]?.deals);
    expect(result.contacts.length).toBeLessThanOrEqual(25);
  });
});
