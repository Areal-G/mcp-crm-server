import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { data, err, isError, PEOPLE, startHarness, type Exchange, type Harness } from '../support/harness.js';

// This file runs the server with CONFIRMATION_MODE=token_fallback, so both confirmation flows can be tested.
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ confirmationMode: 'token_fallback' });
});
afterAll(async () => {
  await h.close();
});

interface DealRow {
  id: number;
  stage: string;
  amount_cents: number;
  version: number;
  owner_email: string;
}

const daysFromNow = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** A fresh deal for each test so tests never depend on each other's changes. */
async function dealOf(email: string, stage = 'proposal'): Promise<DealRow> {
  const { rows } = await h.db.query<{ id: number }>(
    `INSERT INTO deals (company_id, owner_id, name, stage, amount_cents, expected_close_date, closed_at, lost_reason)
     SELECT c.id, u.id, 'Test deal ' || gen_random_uuid(), $2::deal_stage, 5000000, current_date + 30,
            CASE WHEN $2::deal_stage IN ('won', 'lost') THEN now() END,
            CASE WHEN $2::deal_stage = 'lost' THEN 'Budget cut' END
       FROM users u JOIN companies c ON c.owner_id = u.id
      WHERE u.email = $1
      LIMIT 1
     RETURNING id`,
    [email, stage],
  );
  return dealRow(rows[0]!.id);
}

async function dealRow(id: number): Promise<DealRow> {
  const { rows } = await h.db.query<DealRow>(
    `SELECT d.id, d.stage, d.amount_cents, d.version, u.email AS owner_email
       FROM deals d JOIN users u ON u.id = d.owner_id WHERE d.id = $1`,
    [id],
  );
  return rows[0]!;
}

async function auditFor(dealId: number): Promise<{ outcome: string; correlation_id: string | null; arguments: any }[]> {
  const { rows } = await h.db.query(
    `SELECT outcome, correlation_id, arguments FROM audit_log
      WHERE operation = 'update_deal' AND (arguments->>'deal_id')::int = $1 ORDER BY id`,
    [dealId],
  );
  return rows as { outcome: string; correlation_id: string | null; arguments: any }[];
}

async function previewToken(
  client: Awaited<ReturnType<Harness['connect']>>,
  args: Record<string, unknown>,
): Promise<string> {
  return data(await client.callTool({ name: 'update_deal', arguments: args })).confirmation_token as string;
}

describe('update_deal: confirmation token flow (client without elicitation)', () => {
  it('previews without changing anything, then applies exactly the previewed change once', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    const args = { deal_id: deal.id, stage: 'negotiation', amount_usd: 62_500 };

    const preview = await client.callTool({ name: 'update_deal', arguments: args });
    expect(data(preview)).toMatchObject({ status: 'confirmation_required', deal: null });
    expect(data(preview).summary).toContain('stage Proposal → Negotiation');
    expect(data(preview).changes).toEqual([
      { field: 'stage', from: 'proposal', to: 'negotiation' },
      { field: 'amount', from: '$50,000.00', to: '$62,500.00' },
    ]);
    expect(await dealRow(deal.id)).toEqual(deal);

    const token = data(preview).confirmation_token as string;
    const applied = await client.callTool({ name: 'update_deal', arguments: { ...args, confirmation_token: token } });
    expect(data(applied)).toMatchObject({ status: 'updated', deal: { stage: 'negotiation', amount_usd: 62_500 } });
    const after = await dealRow(deal.id);
    expect(after).toMatchObject({ stage: 'negotiation', amount_cents: 6_250_000, version: deal.version + 1 });

    // The preview and the change share one correlation id; the token itself is never stored.
    const audit = await auditFor(deal.id);
    expect(audit.map((row) => row.outcome)).toEqual(['confirmation_requested', 'ok']);
    expect(audit[0]?.correlation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(audit[1]?.correlation_id).toBe(audit[0]?.correlation_id);
    expect(audit[1]?.arguments.confirmation_token).toBe('[redacted]');

    const replay = await client.callTool({ name: 'update_deal', arguments: { ...args, confirmation_token: token } });
    expect(err(replay).code).toBe('confirmation_invalid');
    expect(await dealRow(deal.id)).toEqual(after);
  });

  it('refuses a token used with different arguments than the preview', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    const token = await previewToken(client, { deal_id: deal.id, stage: 'won' });
    const swapped = await client.callTool({
      name: 'update_deal',
      arguments: { deal_id: deal.id, stage: 'won', amount_usd: 1, confirmation_token: token },
    });
    expect(err(swapped)).toMatchObject({ code: 'confirmation_invalid' });
    expect(err(swapped).message).toContain('differ');
    expect(await dealRow(deal.id)).toEqual(deal);
  });

  it("refuses another person's token", async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const leo = await h.connect(PEOPLE.leo);
    const maya = await h.connect(PEOPLE.manager);
    const args = { deal_id: deal.id, stage: 'won' };
    const token = await previewToken(leo, args);
    const stolen = await maya.callTool({ name: 'update_deal', arguments: { ...args, confirmation_token: token } });
    expect(err(stolen).code).toBe('confirmation_invalid');
    expect(await dealRow(deal.id)).toEqual(deal);
  });

  it('refuses a token minted for the same person in another app', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const claude = await h.connect({ ...PEOPLE.leo, azp: 'claude' });
    const other = await h.connect({ ...PEOPLE.leo, azp: 'some-other-app' });
    const args = { deal_id: deal.id, stage: 'won' };
    const token = await previewToken(claude, args);
    const result = await other.callTool({ name: 'update_deal', arguments: { ...args, confirmation_token: token } });
    expect(err(result).message).toContain('another app');
    expect(await dealRow(deal.id)).toEqual(deal);
  });

  it('refuses a tampered token', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    const args = { deal_id: deal.id, stage: 'won' };
    const token = await previewToken(client, args);
    const [body, signature] = token.split('.') as [string, string];
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, unknown>;
    const forged = `${Buffer.from(JSON.stringify({ ...claims, exp: (claims.exp as number) + 86_400 })).toString('base64url')}.${signature}`;
    const result = await client.callTool({ name: 'update_deal', arguments: { ...args, confirmation_token: forged } });
    expect(err(result).code).toBe('confirmation_invalid');
    expect(await dealRow(deal.id)).toEqual(deal);
  });

  it('re-checks permissions at confirmation: a deal reassigned after the preview is refused', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const leo = await h.connect(PEOPLE.leo);
    const args = { deal_id: deal.id, stage: 'won' };
    const token = await previewToken(leo, args);
    // Reassigned without touching the version, so only the permission check can stop the change.
    await h.db.query(`UPDATE deals SET owner_id = (SELECT id FROM users WHERE email = 'ava@acme.test') WHERE id = $1`, [
      deal.id,
    ]);
    const result = await leo.callTool({ name: 'update_deal', arguments: { ...args, confirmation_token: token } });
    expect(err(result).code).toBe('forbidden');
    expect((await dealRow(deal.id)).stage).toBe('proposal');
  });

  it('refuses to apply a preview when someone changed the deal in between (no lost updates)', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const leo = await h.connect(PEOPLE.leo);
    const args = { deal_id: deal.id, amount_usd: 70_000 };
    const token = await previewToken(leo, args);

    const maya = await h.connect(PEOPLE.manager);
    const other = { deal_id: deal.id, expected_close_date: daysFromNow(60) };
    await maya.callTool({
      name: 'update_deal',
      arguments: { ...other, confirmation_token: await previewToken(maya, other) },
    });

    const late = await leo.callTool({ name: 'update_deal', arguments: { ...args, confirmation_token: token } });
    expect(err(late).code).toBe('conflict');
    expect((await dealRow(deal.id)).amount_cents).toBe(5_000_000);
  });

  it('uses a confirmation token at most once even when confirmations race', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    const args = { deal_id: deal.id, amount_usd: 51_000 };
    const token = await previewToken(client, args);
    const usedBefore = await h.db.query<{ n: number }>('SELECT count(*)::int AS n FROM used_confirmations');
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        client.callTool({ name: 'update_deal', arguments: { ...args, confirmation_token: token } }),
      ),
    );
    expect(results.filter((result) => !isError(result))).toHaveLength(1);
    for (const loser of results.filter(isError))
      expect(['confirmation_invalid', 'conflict']).toContain(err(loser).code);
    expect((await dealRow(deal.id)).version).toBe(deal.version + 1);
    const usedAfter = await h.db.query<{ n: number }>('SELECT count(*)::int AS n FROM used_confirmations');
    expect(usedAfter.rows[0]!.n).toBe(usedBefore.rows[0]!.n + 1);
  });

  it('returns the first result when a confirmed change is retried with the same idempotency key', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    const args = { deal_id: deal.id, amount_usd: 55_000, idempotency_key: 'deal-retry-0001' };
    const token = await previewToken(client, args);
    const first = await client.callTool({ name: 'update_deal', arguments: { ...args, confirmation_token: token } });
    const retry = await client.callTool({ name: 'update_deal', arguments: { ...args, confirmation_token: token } });
    expect(data(retry)).toEqual(data(first));
    expect((await dealRow(deal.id)).version).toBe(deal.version + 1);
    expect((await auditFor(deal.id)).map((row) => row.outcome)).toEqual(['confirmation_requested', 'ok', 'replayed']);
  });

  it('refuses confirmation tokens when the server is in elicitation_only mode', async () => {
    const strict = await startHarness({ confirmationMode: 'elicitation_only' });
    try {
      const { rows } = await strict.db.query<{ id: number }>(
        `SELECT d.id FROM deals d JOIN users u ON u.id = d.owner_id
          WHERE u.email = $1 AND d.stage NOT IN ('won', 'lost') ORDER BY d.id LIMIT 1`,
        [PEOPLE.leo.email],
      );
      const args = { deal_id: rows[0]!.id, amount_usd: 1 };
      const noForms = await strict.connect(PEOPLE.leo);
      const refused = await noForms.callTool({ name: 'update_deal', arguments: args });
      expect(err(refused).code).toBe('forbidden');
      expect(err(refused).message).toContain('cannot ask');
      // A token minted by another server with the same secret is still refused here.
      const token = await previewToken(await h.connect(PEOPLE.leo), args);
      const withToken = await noForms.callTool({
        name: 'update_deal',
        arguments: { ...args, confirmation_token: token },
      });
      expect(err(withToken).message).toContain('turned off');

      const withForms = await strict.connect(PEOPLE.leo, 'accept');
      expect(data(await withForms.callTool({ name: 'update_deal', arguments: args })).status).toBe('updated');
    } finally {
      await strict.close();
    }
  });
});

describe('update_deal: elicitation flow (client can ask the person)', () => {
  it('asks the person with a plain summary and applies the change when they accept', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const asked: string[] = [];
    const client = await h.connect(PEOPLE.leo, (message) => {
      asked.push(message);
      return 'accept';
    });
    const result = await client.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, stage: 'won' } });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^Update "Test deal .*" at ".*": stage Proposal → Won\. Apply this change\?$/);
    expect(data(result)).toMatchObject({ status: 'updated', deal: { stage: 'won' } });
    const { rows } = await h.db.query('SELECT closed_at IS NOT NULL AS closed FROM deals WHERE id = $1', [deal.id]);
    expect(rows[0]).toEqual({ closed: true });
    // The question and the answer are two audit rows that share one correlation id.
    const audit = await auditFor(deal.id);
    expect(audit.map((row) => row.outcome)).toEqual(['confirmation_requested', 'ok']);
    expect(audit[0]?.correlation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(audit[1]?.correlation_id).toBe(audit[0]?.correlation_id);
  });

  it.each(['decline', 'cancel'] as const)('changes nothing when the person chooses %s', async (answer) => {
    const deal = await dealOf(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo, answer);
    const result = await client.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, stage: 'won' } });
    expect(data(result).status).toBe('cancelled');
    expect(await dealRow(deal.id)).toEqual(deal);
    expect((await auditFor(deal.id)).map((row) => row.outcome)).toEqual(['confirmation_requested', 'cancelled']);
  });

  it('does not apply the change when the deal changed while the person was deciding', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo, async () => {
      await h.db.query('UPDATE deals SET amount_cents = 1, version = version + 1 WHERE id = $1', [deal.id]);
      return 'accept' as const;
    });
    const result = await client.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, stage: 'won' } });
    expect(err(result).code).toBe('conflict');
    expect((await dealRow(deal.id)).stage).toBe('proposal');
  });

  it('refuses a replayed confirmation whose arguments were changed on the wire', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const exchanges: Exchange[] = [];
    // Answer "decline" so nothing changes; then forge an "accept" retry for a bigger change with the same state.
    const client = await h.connect(PEOPLE.leo, 'decline', exchanges);
    await client.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, amount_usd: 60_000 } });
    const retry = exchanges.find(
      (exchange) => exchange.body.method === 'tools/call' && exchange.body.params?.requestState !== undefined,
    );
    if (!retry) throw new Error('The client did not send a second round with requestState.');
    const forged = (args: object) => ({
      ...retry.body,
      id: 99,
      params: {
        ...retry.body.params,
        arguments: args,
        inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
      },
    });

    const headers = { ...retry.headers };
    const tampered = await h.post(forged({ deal_id: deal.id, amount_usd: 1 }), headers);
    expect(await tampered.text()).toContain('confirmation_invalid');
    expect(await dealRow(deal.id)).toEqual(deal);

    // The same state with the original arguments is honoured: the server keeps no other memory between rounds.
    const honest = await h.post(forged({ deal_id: deal.id, amount_usd: 60_000 }), headers);
    expect(await honest.text()).toContain('"status":"updated"');
    expect((await dealRow(deal.id)).amount_cents).toBe(6_000_000);
  });

  it("refuses another person's pending confirmation, replayed with their own token", async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const exchanges: Exchange[] = [];
    const leo = await h.connect(PEOPLE.leo, 'decline', exchanges);
    await leo.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, amount_usd: 60_000 } });
    const retry = exchanges.find(
      (exchange) => exchange.body.method === 'tools/call' && exchange.body.params?.requestState !== undefined,
    );
    if (!retry) throw new Error('The client did not send a second round with requestState.');
    const body = {
      ...retry.body,
      id: 98,
      params: { ...retry.body.params, inputResponses: { confirm: { action: 'accept', content: { confirm: true } } } },
    };
    // Maya is a manager and could make this change herself, but not by accepting Leo's question.
    const response = await h.post(body, { ...retry.headers, authorization: `Bearer ${await h.token(PEOPLE.manager)}` });
    expect(await response.text()).toContain('confirmation_invalid');
    expect(await dealRow(deal.id)).toEqual(deal);
  });
});

describe('update_deal: who may change what', () => {
  it("does not let a rep change another rep's deal, and records the refusal", async () => {
    const deal = await dealOf(PEOPLE.ava.email);
    const leo = await h.connect(PEOPLE.leo, 'accept');
    const result = await leo.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, stage: 'won' } });
    expect(err(result).code).toBe('forbidden');
    expect(await dealRow(deal.id)).toEqual(deal);
    expect((await auditFor(deal.id)).map((row) => row.outcome)).toEqual(['denied']);
  });

  it('lets a manager change any open deal', async () => {
    const deal = await dealOf(PEOPLE.ava.email);
    const maya = await h.connect(PEOPLE.manager, 'accept');
    const result = await maya.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, stage: 'qualified' } });
    expect(data(result).status).toBe('updated');
  });

  it('does not offer write tools to a viewer, even with a crm:write token', async () => {
    const viewer = await h.connect({ ...PEOPLE.viewer, scope: 'openid crm:read crm:write' }, 'accept');
    const names = (await viewer.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain('update_deal');
    await expect(viewer.callTool({ name: 'update_deal', arguments: { deal_id: 1, stage: 'won' } })).rejects.toThrow(
      /not found/,
    );
  });

  it('needs a reason to mark a deal lost, and keeps it', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const leo = await h.connect(PEOPLE.leo, 'accept');
    const missing = await leo.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, stage: 'lost' } });
    expect(err(missing).code).toBe('invalid_input');
    const ok = await leo.callTool({
      name: 'update_deal',
      arguments: { deal_id: deal.id, stage: 'lost', lost_reason: 'Chose a competitor' },
    });
    expect(data(ok).status).toBe('updated');
    const detail = data(await leo.callTool({ name: 'get_deal', arguments: { deal_id: deal.id } }));
    expect(detail.deal.lost_reason).toBe('Chose a competitor');
  });

  it('lets only a manager touch a closed deal, and reopening needs a new close date', async () => {
    const deal = await dealOf(PEOPLE.leo.email, 'won');
    const leo = await h.connect(PEOPLE.leo, 'accept');
    const byRep = await leo.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, amount_usd: 1 } });
    expect(err(byRep).code).toBe('forbidden');
    const maya = await h.connect(PEOPLE.manager, 'accept');
    const noDate = await maya.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, stage: 'negotiation' } });
    expect(err(noDate).message).toContain('expected_close_date');
    const reopened = await maya.callTool({
      name: 'update_deal',
      arguments: { deal_id: deal.id, stage: 'negotiation', expected_close_date: daysFromNow(30) },
    });
    expect(data(reopened).status).toBe('updated');
    const { rows } = await h.db.query('SELECT closed_at FROM deals WHERE id = $1', [deal.id]);
    expect(rows[0]).toEqual({ closed_at: null });
  });

  it('keeps the original close time when a manager corrects a closed deal', async () => {
    const deal = await dealOf(PEOPLE.leo.email, 'won');
    const before = await h.db.query<{ closed_at: Date }>('SELECT closed_at FROM deals WHERE id = $1', [deal.id]);
    const maya = await h.connect(PEOPLE.manager, 'accept');
    await maya.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, amount_usd: 49_000 } });
    const after = await h.db.query<{ closed_at: Date }>('SELECT closed_at FROM deals WHERE id = $1', [deal.id]);
    expect(after.rows[0]?.closed_at).toEqual(before.rows[0]?.closed_at);
  });

  it('rejects a change that changes nothing, and close dates in the past', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const leo = await h.connect(PEOPLE.leo, 'accept');
    const same = await leo.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, stage: 'proposal' } });
    expect(err(same).message).toContain('Nothing would change');
    const past = await leo.callTool({
      name: 'update_deal',
      arguments: { deal_id: deal.id, expected_close_date: daysFromNow(-1) },
    });
    expect(err(past).message).toContain('past');
  });

  it('rejects fractions of a cent instead of silently rounding money', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const leo = await h.connect(PEOPLE.leo, 'accept');
    const result = await leo.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, amount_usd: 10.005 } });
    expect(err(result).code).toBe('invalid_input');
  });

  it('records every stage change in the deal history', async () => {
    const deal = await dealOf(PEOPLE.leo.email);
    const leo = await h.connect(PEOPLE.leo, 'accept');
    await leo.callTool({ name: 'update_deal', arguments: { deal_id: deal.id, stage: 'negotiation' } });
    const detail = data(await leo.callTool({ name: 'get_deal', arguments: { deal_id: deal.id } }));
    expect(detail.stage_history.at(-1)).toMatchObject({
      from_stage: 'proposal',
      to_stage: 'negotiation',
      changed_by: 'Leo Park',
    });
  });
});

describe('create_deal', () => {
  it('lets a rep open a deal on their own account, and records it in the history', async () => {
    const { rows } = await h.db.query<{ id: number }>(
      `SELECT c.id FROM companies c JOIN users u ON u.id = c.owner_id WHERE u.email = $1 ORDER BY c.id LIMIT 1`,
      [PEOPLE.leo.email],
    );
    const leo = await h.connect(PEOPLE.leo);
    const created = data(
      await leo.callTool({
        name: 'create_deal',
        arguments: {
          company_id: rows[0]!.id,
          name: 'Expansion',
          amount_usd: 12_000,
          expected_close_date: daysFromNow(45),
        },
      }),
    );
    expect(created.deal).toMatchObject({ name: 'Expansion', stage: 'lead', owner: { email: 'leo@acme.test' } });
    const detail = data(await leo.callTool({ name: 'get_deal', arguments: { deal_id: created.deal.id } }));
    expect(detail.stage_history).toEqual([expect.objectContaining({ from_stage: null, to_stage: 'lead' })]);
  });

  it("refuses a rep opening a deal on another rep's account, or opening it already won", async () => {
    const { rows } = await h.db.query<{ id: number }>(
      `SELECT c.id FROM companies c JOIN users u ON u.id = c.owner_id WHERE u.email = $1 ORDER BY c.id LIMIT 1`,
      [PEOPLE.ava.email],
    );
    const leo = await h.connect(PEOPLE.leo);
    const result = await leo.callTool({
      name: 'create_deal',
      arguments: { company_id: rows[0]!.id, name: 'Poach', amount_usd: 1, expected_close_date: daysFromNow(10) },
    });
    expect(err(result).code).toBe('forbidden');
    const won = await leo.callTool({
      name: 'create_deal',
      arguments: {
        company_id: rows[0]!.id,
        name: 'Won',
        amount_usd: 1,
        expected_close_date: daysFromNow(10),
        stage: 'won',
      },
    });
    expect(isError(won)).toBe(true);
  });
});
