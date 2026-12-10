/**
 * Measures tool-call latency against the running stack (docker compose up), end to end over HTTP: token check,
 * rate limit, role lookup, the query, the audit row. The default limit of 120 reads a minute would stop it, so
 * start the server with a higher one first:
 *   RATE_LIMIT_READS_PER_MINUTE=100000 LOG_LEVEL=warn docker compose up -d crm-mcp
 *   npm run bench [-- calls-per-tool]
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { MCP_URL, passwordToken } from './keycloak.js';

const perTool = Number(process.argv[2] ?? 200);
const token = await passwordToken('maya', 'openid crm:write crm:audit');
const client = new Client({ name: 'crm-bench', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
await client.connect(
  new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }),
);

const someDeal = (
  (await client.callTool({ name: 'list_deals', arguments: { limit: 1 } })) as {
    structuredContent: { deals: { id: number }[] };
  }
).structuredContent.deals[0]?.id;

const cases: [string, Record<string, unknown>][] = [
  ['search_companies', { query: 'a', limit: 20 }],
  ['list_deals', { limit: 20 }],
  ['get_deal', { deal_id: someDeal }],
  ['pipeline_summary', {}],
  ['list_tasks', { assignee: 'all', limit: 20 }],
];

const percentile = (sorted: number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;

process.stdout.write(`${perTool} sequential calls per tool, after 10 warm-up calls\n\n`);
process.stdout.write(`${'tool'.padEnd(18)}${'p50'.padStart(9)}${'p95'.padStart(9)}${'p99'.padStart(9)}\n`);
for (const [name, args] of cases) {
  for (let i = 0; i < 10; i += 1) await client.callTool({ name, arguments: args });
  const times: number[] = [];
  for (let i = 0; i < perTool; i += 1) {
    const started = performance.now();
    const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean };
    times.push(performance.now() - started);
    if (result.isError) throw new Error(`${name} failed during the benchmark`);
  }
  times.sort((a, b) => a - b);
  const ms = (value: number) => `${value.toFixed(1)} ms`.padStart(9);
  process.stdout.write(
    `${name.padEnd(18)}${ms(percentile(times, 0.5))}${ms(percentile(times, 0.95))}${ms(percentile(times, 0.99))}\n`,
  );
}
await client.close();
