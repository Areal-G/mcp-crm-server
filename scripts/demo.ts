/**
 * A scripted session against the running stack (docker compose up), printed the way a person would see it:
 * a manager reviews the pipeline, a rep updates a deal and confirms it, a rep is refused someone else's deal,
 * and the manager reads the audit trail. Run with: npm run demo
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { MCP_URL, passwordToken } from './keycloak.js';

const color = process.stdout.isTTY || process.env.FORCE_COLOR ? (code: number) => `\u001B[${code}m` : () => '';
const dim = (text: string) => `${color(2)}${text}${color(0)}`;
const bold = (text: string) => `${color(1)}${text}${color(0)}`;
const green = (text: string) => `${color(32)}${text}${color(0)}`;
const red = (text: string) => `${color(31)}${text}${color(0)}`;
const cyan = (text: string) => `${color(36)}${text}${color(0)}`;
const say = (line = '') => {
  process.stdout.write(`${line}\n`);
};

type Result = { structuredContent?: Record<string, unknown>; isError?: boolean; content?: { text?: string }[] };

async function signIn(username: string, scope: string, onConfirm?: (question: string) => boolean): Promise<Client> {
  const client = new Client(
    { name: 'crm-demo', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' }, ...(onConfirm ? { capabilities: { elicitation: { form: {} } } } : {}) },
  );
  if (onConfirm) {
    client.setRequestHandler('elicitation/create', (request) => {
      const question = 'message' in request.params ? request.params.message : '';
      return onConfirm(question) ? { action: 'accept', content: { confirm: true } } : { action: 'decline' };
    });
  }
  const token = await passwordToken(username, scope);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(MCP_URL), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

async function call(client: Client, who: string, name: string, args: Record<string, unknown>): Promise<Result> {
  say(`${cyan(`${who} ▸ ${name}`)} ${dim(JSON.stringify(args))}`);
  const result = (await client.callTool({ name, arguments: args })) as Result;
  // The text block ends with a JSON copy of the result for models; a person reads the first paragraph.
  const text = (result.content?.[0]?.text ?? '').split('\n')[0] ?? '';
  say(result.isError ? red(`  ✗ ${text}`) : green(`  ✓ ${text}`));
  return result;
}

const maya = await signIn('maya', 'openid crm:audit');
const leo = await signIn('leo', 'openid crm:write', (question) => {
  say(`  ${bold('Leo’s app asks:')} ${question}`);
  say(`  ${bold('Leo:')} Yes`);
  return true;
});

say(bold('1. Maya (sales manager) reviews the team pipeline'));
const summary = (await call(maya, 'maya', 'pipeline_summary', {})).structuredContent ?? {};
const usd = (value: number) =>
  value.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
for (const stage of summary.open_stages as {
  stage: string;
  deals: number;
  amount_usd: number;
  weighted_usd: number;
}[]) {
  say(
    dim(
      `     ${stage.stage.padEnd(12)} ${String(stage.deals).padStart(3)} deals ${usd(stage.amount_usd).padStart(12)}` +
        `   weighted ${usd(stage.weighted_usd)}`,
    ),
  );
}
say();

say(bold('2. Leo looks for his deals that went quiet'));
const stale = (await call(leo, 'leo', 'list_deals', { owner: 'me', stale_days: 21, limit: 3 })).structuredContent ?? {};
for (const deal of stale.deals as { id: number; name: string; amount: string; days_since_activity: number | null }[]) {
  say(dim(`     #${deal.id} ${deal.name}  ${deal.amount}  quiet ${deal.days_since_activity ?? '?'} days`));
}
say();

say(bold('3. Leo moves a deal forward; his app asks him first'));
const deal = (stale.deals as { id: number; amount_usd: number }[])[0];
if (deal) {
  await call(leo, 'leo', 'log_activity', {
    deal_id: deal.id,
    kind: 'call',
    subject: 'Pricing call, they want a 2-year term',
  });
  await call(leo, 'leo', 'update_deal', { deal_id: deal.id, stage: 'negotiation', amount_usd: deal.amount_usd + 5000 });
}
say();

say(bold("4. Leo tries to close a colleague's deal"));
const avas = (await maya.callTool({ name: 'list_deals', arguments: { owner: 'ava@acme.test', limit: 1 } })) as Result;
const avaDeal = (avas.structuredContent?.deals as { id: number }[] | undefined)?.[0];
if (avaDeal) await call(leo, 'leo', 'update_deal', { deal_id: avaDeal.id, stage: 'won' });
say();

say(bold('5. Maya checks what happened'));
const audit =
  (await call(maya, 'maya', 'recent_audit_events', { user_email: 'leo@acme.test', limit: 5 })).structuredContent ?? {};
for (const event of audit.events as {
  occurred_at: string;
  operation: string;
  outcome: string;
  error: string | null;
}[]) {
  say(
    dim(
      `     ${event.occurred_at.slice(11, 19)}  ${event.operation.padEnd(18)} ${event.outcome.padEnd(22)} ${event.error ?? ''}`,
    ),
  );
}

await Promise.allSettled([maya.close(), leo.close()]);
