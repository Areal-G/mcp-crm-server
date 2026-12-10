import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { data, err, isError, PEOPLE, startHarness, type Harness } from '../support/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

async function companyOwnedBy(email: string): Promise<number> {
  const { rows } = await h.db.query<{ id: number }>(
    'SELECT c.id FROM companies c JOIN users u ON u.id = c.owner_id WHERE u.email = $1 ORDER BY c.id LIMIT 1',
    [email],
  );
  return rows[0]!.id;
}

async function openDealOwnedBy(email: string): Promise<number> {
  const { rows } = await h.db.query<{ id: number }>(
    `SELECT d.id FROM deals d JOIN users u ON u.id = d.owner_id
      WHERE u.email = $1 AND d.stage NOT IN ('won', 'lost') ORDER BY d.id LIMIT 1`,
    [email],
  );
  return rows[0]!.id;
}

const daysFromNow = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await h.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params);
  return rows[0]!.n;
}

describe('reads', () => {
  it('pages through every company exactly once', async () => {
    const client = await h.connect(PEOPLE.viewer);
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const result = data(
        await client.callTool({ name: 'search_companies', arguments: cursor ? { limit: 7, cursor } : { limit: 7 } }),
      );
      seen.push(...(result.companies as { id: number }[]).map((company) => company.id));
      cursor = result.next_cursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(await count('companies'));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('pages through every deal exactly once, across equal close dates', async () => {
    const client = await h.connect(PEOPLE.viewer);
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const args = { include_closed: true, limit: 9, ...(cursor ? { cursor } : {}) };
      const result = data(await client.callTool({ name: 'list_deals', arguments: args }));
      seen.push(...(result.deals as { id: number }[]).map((deal) => deal.id));
      cursor = result.next_cursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(await count('deals'));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('refuses a cursor from another list', async () => {
    const client = await h.connect(PEOPLE.viewer);
    const companies = data(await client.callTool({ name: 'search_companies', arguments: { limit: 1 } }));
    const result = await client.callTool({ name: 'list_deals', arguments: { cursor: companies.next_cursor } });
    expect(err(result)).toMatchObject({ code: 'invalid_input' });
    expect(err(result).message).toContain('cursor');
  });

  it('treats search text as text: LIKE wildcards and quotes match nothing special', async () => {
    const client = await h.connect(PEOPLE.viewer);
    for (const query of ['%', '_', "'; DROP TABLE deals; --", '\\']) {
      const result = await client.callTool({ name: 'search_companies', arguments: { query } });
      expect(data(result).companies).toEqual([]);
    }
    expect(await count('deals')).toBeGreaterThan(0);
  });

  it('finds a company by part of its name, case-insensitively', async () => {
    const client = await h.connect(PEOPLE.viewer);
    const result = await client.callTool({ name: 'search_companies', arguments: { query: 'northWIND' } });
    expect((data(result).companies as { name: string }[]).map((company) => company.name)).toEqual([
      'Northwind Logistics',
    ]);
  });

  it('stale_days returns only open deals that have gone quiet that long, and refuses closed stages', async () => {
    const client = await h.connect(PEOPLE.viewer);
    const deals = data(await client.callTool({ name: 'list_deals', arguments: { stale_days: 21, limit: 50 } }))
      .deals as { stage: string; days_since_activity: number | null }[];
    expect(deals.length).toBeGreaterThan(0);
    for (const deal of deals) {
      expect(['won', 'lost']).not.toContain(deal.stage);
      expect(deal.days_since_activity === null || deal.days_since_activity >= 21).toBe(true);
    }
    const nonsense = await client.callTool({ name: 'list_deals', arguments: { stale_days: 21, stage: 'won' } });
    expect(err(nonsense).code).toBe('invalid_input');
  });

  it('"me" filters to the signed-in person, and an unknown email is a clear error', async () => {
    const client = await h.connect(PEOPLE.leo);
    const mine = await client.callTool({ name: 'list_deals', arguments: { owner: 'me', limit: 50 } });
    const deals = data(mine).deals as { owner: { email: string } }[];
    expect(deals.length).toBeGreaterThan(0);
    for (const deal of deals) expect(deal.owner.email).toBe('leo@acme.test');
    const unknown = await client.callTool({ name: 'list_deals', arguments: { owner: 'ghost@acme.test' } });
    expect(err(unknown).code).toBe('invalid_input');
    expect(err(unknown).message).toContain('list_team_members');
  });

  it('pipeline_summary agrees with the deals it summarises', async () => {
    const client = await h.connect(PEOPLE.manager);
    const summary = data(await client.callTool({ name: 'pipeline_summary', arguments: {} }));
    const { rows } = await h.db.query<{ n: number; cents: string }>(
      `SELECT count(*)::int AS n, sum(amount_cents)::text AS cents FROM deals WHERE stage NOT IN ('won', 'lost')`,
    );
    expect(summary.open_deals).toBe(rows[0]!.n);
    expect(summary.owner).toBeNull();
    const stages = summary.open_stages as { amount_usd: number; weighted_usd: number; probability: number }[];
    expect(Math.round(stages.reduce((sum, stage) => sum + stage.amount_usd, 0) * 100)).toBe(Number(rows[0]!.cents));
    for (const stage of stages) expect(stage.weighted_usd).toBeCloseTo(stage.amount_usd * stage.probability, 2);
  });

  it('get_company returns its contacts, deals and recent activity', async () => {
    const client = await h.connect(PEOPLE.viewer);
    const id = await companyOwnedBy(PEOPLE.leo.email);
    const result = data(await client.callTool({ name: 'get_company', arguments: { company_id: id } }));
    expect(result.company.id).toBe(id);
    expect(result.contacts.length).toBeGreaterThan(0);
    for (const deal of result.deals as { company: { id: number } }[]) expect(deal.company.id).toBe(id);
    expect(Array.isArray(result.recent_activities)).toBe(true);
  });

  it('search_contacts needs something to search for', async () => {
    const client = await h.connect(PEOPLE.viewer);
    expect(err(await client.callTool({ name: 'search_contacts', arguments: {} })).code).toBe('invalid_input');
    const found = data(
      await client.callTool({
        name: 'search_contacts',
        arguments: { company_id: await companyOwnedBy('leo@acme.test') },
      }),
    );
    expect(found.contacts.length).toBeGreaterThan(0);
  });

  it('list_team_members lists active people and finds them by part of a name', async () => {
    const client = await h.connect(PEOPLE.viewer);
    const all = data(await client.callTool({ name: 'list_team_members', arguments: {} })).members as {
      email: string;
      role: string;
    }[];
    expect(all.map((member) => member.email)).toEqual(expect.arrayContaining(['maya@acme.test', 'leo@acme.test']));
    const some = data(await client.callTool({ name: 'list_team_members', arguments: { query: 'leo' } })).members;
    expect(some.map((member: { email: string }) => member.email)).toEqual(['leo@acme.test']);
  });

  it('list_activities pages newest first and filters by kind and day', async () => {
    const client = await h.connect(PEOPLE.viewer);
    const result = data(
      await client.callTool({
        name: 'list_activities',
        arguments: { kind: 'call', since: daysFromNow(-60), limit: 20 },
      }),
    );
    const activities = result.activities as { kind: string; occurred_at: string }[];
    expect(activities.length).toBeGreaterThan(0);
    for (const activity of activities) expect(activity.kind).toBe('call');
    const times = activities.map((activity) => Date.parse(activity.occurred_at));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    expect(Math.min(...times)).toBeGreaterThanOrEqual(Date.parse(`${daysFromNow(-60)}T00:00:00Z`));
  });

  it('pages through activities logged in the same second without skipping any', async () => {
    // A deal of its own, so no other test's activities interleave; five activities within one past second.
    const { rows } = await h.db.query<{ id: number }>(
      `INSERT INTO deals (company_id, owner_id, name, stage, amount_cents, expected_close_date)
       SELECT c.id, c.owner_id, 'Paging test deal', 'lead', 100, current_date + 30 FROM companies c LIMIT 1
       RETURNING id`,
    );
    const dealId = rows[0]!.id;
    await h.db.query(
      `INSERT INTO activities (company_id, deal_id, author_id, kind, subject, occurred_at)
       SELECT d.company_id, d.id, d.owner_id, 'note', 'Same second ' || n,
              date_trunc('second', now()) - interval '1 minute' + n * interval '123 milliseconds'
         FROM deals d, generate_series(1, 5) AS n WHERE d.id = $1`,
      [dealId],
    );
    const client = await h.connect(PEOPLE.viewer);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const result = data(
        await client.callTool({
          name: 'list_activities',
          arguments: { deal_id: dealId, limit: 1, ...(cursor ? { cursor } : {}) },
        }),
      );
      seen.push(...(result.activities as { subject: string }[]).map((activity) => activity.subject));
      cursor = result.next_cursor ?? undefined;
    }
    expect(seen).toEqual(['Same second 5', 'Same second 4', 'Same second 3', 'Same second 2', 'Same second 1']);
  });

  it('pages through contacts and tasks exactly once', async () => {
    const client = await h.connect(PEOPLE.manager);
    for (const [name, key, args, table] of [
      ['search_contacts', 'contacts', { query: 'a' }, `contacts WHERE full_name ILIKE '%a%' OR email ILIKE '%a%'`],
      ['list_tasks', 'tasks', { assignee: 'all', include_done: true }, 'tasks'],
    ] as const) {
      const seen: number[] = [];
      let cursor: string | undefined;
      do {
        const result = data(
          await client.callTool({ name, arguments: { ...args, limit: 7, ...(cursor ? { cursor } : {}) } }),
        );
        seen.push(...(result[key] as { id: number }[]).map((row) => row.id));
        cursor = result.next_cursor ?? undefined;
      } while (cursor);
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.length).toBe(await count(table));
    }
  });

  it('list_tasks defaults to my open tasks and says what day overdue is measured against', async () => {
    const leo = await h.connect(PEOPLE.leo);
    const result = data(await leo.callTool({ name: 'list_tasks', arguments: {} }));
    expect(result.today).toBe(new Date().toISOString().slice(0, 10));
    expect(result.assignee).toMatchObject({ email: 'leo@acme.test' });
    for (const task of result.tasks as {
      assignee: { email: string };
      done: boolean;
      overdue: boolean;
      due_date: string;
    }[]) {
      expect(task.assignee.email).toBe('leo@acme.test');
      expect(task.done).toBe(false);
      expect(task.overdue).toBe(task.due_date < result.today);
    }
    const everyone = data(await leo.callTool({ name: 'list_tasks', arguments: { assignee: 'all' } }));
    expect(everyone.assignee).toBeNull();
  });
});

describe('log_activity and tasks', () => {
  it("logs a call on own deal and moves the deal's last activity forward", async () => {
    const dealId = await openDealOwnedBy(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    const result = await client.callTool({
      name: 'log_activity',
      arguments: { deal_id: dealId, kind: 'call', subject: 'Pricing call', body: 'They want a 3-year term.' },
    });
    expect(data(result).activity).toMatchObject({ kind: 'call', subject: 'Pricing call', deal_id: dealId });
    const deal = data(await client.callTool({ name: 'get_deal', arguments: { deal_id: dealId } }));
    expect(deal.deal.days_since_activity).toBe(0);
    expect(deal.recent_activities[0].subject).toBe('Pricing call');
  });

  it('stores the activity text without invisible characters, and keeps the body out of the audit log', async () => {
    const dealId = await openDealOwnedBy(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    const result = data(
      await client.callTool({
        name: 'log_activity',
        arguments: { deal_id: dealId, kind: 'note', subject: 'Call‮back', body: 'Secret pricing: $9k' },
      }),
    );
    expect(result.activity.subject).toBe('Callback');
    const { rows } = await h.db.query(
      `SELECT arguments FROM audit_log WHERE operation = 'log_activity' ORDER BY id DESC LIMIT 1`,
    );
    expect(JSON.stringify(rows[0])).not.toContain('Secret pricing');
  });

  it("does not move a deal's last activity back when an older activity is logged", async () => {
    const dealId = await openDealOwnedBy(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    await client.callTool({ name: 'log_activity', arguments: { deal_id: dealId, kind: 'note', subject: 'Today' } });
    const before = await h.db.query('SELECT last_activity_at FROM deals WHERE id = $1', [dealId]);
    await client.callTool({
      name: 'log_activity',
      arguments: { deal_id: dealId, kind: 'call', subject: 'Last week', occurred_at: `${daysFromNow(-7)}T10:00:00Z` },
    });
    const after = await h.db.query('SELECT last_activity_at FROM deals WHERE id = $1', [dealId]);
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it("refuses to log on another rep's account", async () => {
    const companyId = await companyOwnedBy(PEOPLE.ava.email);
    const client = await h.connect(PEOPLE.leo);
    const result = await client.callTool({
      name: 'log_activity',
      arguments: { company_id: companyId, kind: 'note', subject: 'Sneaky note' },
    });
    expect(err(result).code).toBe('forbidden');
  });

  it('refuses a contact from another company', async () => {
    const dealId = await openDealOwnedBy(PEOPLE.leo.email);
    const { rows } = await h.db.query<{ id: number }>(
      'SELECT ct.id FROM contacts ct JOIN deals d ON d.id = $1 WHERE ct.company_id <> d.company_id LIMIT 1',
      [dealId],
    );
    const client = await h.connect(PEOPLE.leo);
    const result = await client.callTool({
      name: 'log_activity',
      arguments: { deal_id: dealId, contact_id: rows[0]!.id, kind: 'email', subject: 'Wrong person' },
    });
    expect(err(result).code).toBe('invalid_input');
    expect(err(result).message).toMatch(/works at .*, not /);
  });

  it('refuses activities in the future or months in the past, and says what today is', async () => {
    const dealId = await openDealOwnedBy(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    const future = await client.callTool({
      name: 'log_activity',
      arguments: { deal_id: dealId, kind: 'meeting', subject: 'Demo', occurred_at: '2999-01-01T10:00:00Z' },
    });
    expect(err(future).message).toContain('future');
    expect(err(future).message).toContain(new Date().toISOString().slice(0, 10));
    const old = await client.callTool({
      name: 'log_activity',
      arguments: { deal_id: dealId, kind: 'meeting', subject: 'Demo', occurred_at: `${daysFromNow(-120)}T10:00:00Z` },
    });
    expect(err(old).message).toContain('90 days');
  });

  it('applies a retried write once when the same idempotency key is sent', async () => {
    const dealId = await openDealOwnedBy(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    const args = { deal_id: dealId, kind: 'note', subject: 'Retry-safe note', idempotency_key: 'note-retry-0001' };
    const first = await client.callTool({ name: 'log_activity', arguments: args });
    const second = await client.callTool({ name: 'log_activity', arguments: args });
    expect(data(second)).toEqual(data(first));
    expect(await count(`activities WHERE subject = 'Retry-safe note'`)).toBe(1);
    const audit = await h.db.query<{ outcome: string }>(
      `SELECT outcome FROM audit_log WHERE operation = 'log_activity' ORDER BY id DESC LIMIT 2`,
    );
    expect(audit.rows.map((row) => row.outcome)).toEqual(['replayed', 'ok']);
  });

  it('applies concurrent retries with the same key once', async () => {
    const dealId = await openDealOwnedBy(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    const args = { deal_id: dealId, kind: 'note', subject: 'Concurrent note', idempotency_key: 'note-race-0001' };
    const results = await Promise.all(
      Array.from({ length: 6 }, () => client.callTool({ name: 'log_activity', arguments: args })),
    );
    expect(results.every((result) => !isError(result))).toBe(true);
    expect(new Set(results.map((result) => data(result).activity.id as number)).size).toBe(1);
    expect(await count(`activities WHERE subject = 'Concurrent note'`)).toBe(1);
  });

  it('refuses an idempotency key reused for a different change', async () => {
    const dealId = await openDealOwnedBy(PEOPLE.leo.email);
    const client = await h.connect(PEOPLE.leo);
    await client.callTool({
      name: 'log_activity',
      arguments: { deal_id: dealId, kind: 'note', subject: 'First', idempotency_key: 'reused-key-0001' },
    });
    const result = await client.callTool({
      name: 'log_activity',
      arguments: { deal_id: dealId, kind: 'note', subject: 'Second', idempotency_key: 'reused-key-0001' },
    });
    expect(err(result).code).toBe('idempotency_mismatch');
  });

  it('keeps idempotency keys per person: the same key from two people makes two changes', async () => {
    const maya = await h.connect(PEOPLE.manager);
    const leo = await h.connect(PEOPLE.leo);
    const dealId = await openDealOwnedBy(PEOPLE.leo.email);
    const args = { deal_id: dealId, kind: 'note', subject: 'Shared key note', idempotency_key: 'shared-key-0001' };
    await leo.callTool({ name: 'log_activity', arguments: args });
    await maya.callTool({ name: 'log_activity', arguments: args });
    expect(await count(`activities WHERE subject = 'Shared key note'`)).toBe(2);
  });

  it('lets a rep create tasks only for themselves; a manager can assign anyone active', async () => {
    const dealId = await openDealOwnedBy(PEOPLE.leo.email);
    const leo = await h.connect(PEOPLE.leo);
    const own = await leo.callTool({
      name: 'create_task',
      arguments: { deal_id: dealId, subject: 'Send revised proposal', due_date: daysFromNow(1) },
    });
    expect(data(own).task.assignee.email).toBe('leo@acme.test');
    const forOther = await leo.callTool({
      name: 'create_task',
      arguments: { deal_id: dealId, subject: 'Do my work', due_date: daysFromNow(1), assignee_email: 'ava@acme.test' },
    });
    expect(err(forOther).code).toBe('forbidden');
    const maya = await h.connect(PEOPLE.manager);
    const assigned = await maya.callTool({
      name: 'create_task',
      arguments: {
        deal_id: dealId,
        subject: 'Review pricing',
        due_date: daysFromNow(1),
        assignee_email: 'ava@acme.test',
      },
    });
    expect(data(assigned).task.assignee.email).toBe('ava@acme.test');

    await h.db.query(`UPDATE users SET active = false WHERE email = 'ava@acme.test'`);
    try {
      const inactive = await maya.callTool({
        name: 'create_task',
        arguments: { deal_id: dealId, subject: 'Nobody', due_date: daysFromNow(1), assignee_email: 'ava@acme.test' },
      });
      expect(err(inactive).message).toContain('list_team_members');
    } finally {
      await h.db.query(`UPDATE users SET active = true WHERE email = 'ava@acme.test'`);
    }
  });

  it('refuses due dates in the past', async () => {
    const leo = await h.connect(PEOPLE.leo);
    const result = await leo.callTool({
      name: 'create_task',
      arguments: { deal_id: await openDealOwnedBy(PEOPLE.leo.email), subject: 'Late', due_date: daysFromNow(-1) },
    });
    expect(err(result).message).toContain('past');
  });

  it('completes a task once, and only for its assignee or a manager', async () => {
    const dealId = await openDealOwnedBy(PEOPLE.leo.email);
    const leo = await h.connect(PEOPLE.leo);
    const task = data(
      await leo.callTool({
        name: 'create_task',
        arguments: { deal_id: dealId, subject: 'Call back', due_date: daysFromNow(1) },
      }),
    ).task as { id: number };
    const ava = await h.connect(PEOPLE.ava);
    expect(err(await ava.callTool({ name: 'complete_task', arguments: { task_id: task.id } })).code).toBe('forbidden');
    const done = await leo.callTool({ name: 'complete_task', arguments: { task_id: task.id } });
    expect(data(done).already_done).toBe(false);
    const again = await leo.callTool({ name: 'complete_task', arguments: { task_id: task.id } });
    expect(data(again).already_done).toBe(true);
    expect(data(again).task.completed_at).toBe(data(done).task.completed_at);
  });
});

describe('audit log', () => {
  it('is append-only, even for the database owner', async () => {
    await expect(h.db.query(`UPDATE audit_log SET outcome = 'ok'`)).rejects.toThrow(/append-only/);
    await expect(h.db.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/);
    await expect(h.db.query('TRUNCATE audit_log')).rejects.toThrow(/append-only/);
  });

  it('lets managers filter it by person, tool and outcome', async () => {
    const maya = await h.connect(PEOPLE.manager);
    const result = data(
      await maya.callTool({
        name: 'recent_audit_events',
        arguments: { user_email: 'leo@acme.test', operation: 'log_activity', outcome: 'ok', limit: 5 },
      }),
    );
    const events = result.events as { who: string; operation: string; outcome: string }[];
    expect(events.length).toBeGreaterThan(0);
    for (const event of events)
      expect(event).toMatchObject({ who: 'leo@acme.test', operation: 'log_activity', outcome: 'ok' });
  });

  it('a failed write leaves no "ok" row and no half-done change', async () => {
    const before = await count(`audit_log WHERE outcome = 'ok'`);
    const activitiesBefore = await count('activities');
    const client = await h.connect(PEOPLE.leo);
    const result = await client.callTool({
      name: 'log_activity',
      arguments: { deal_id: 999_999, kind: 'note', subject: 'Nope' },
    });
    expect(err(result).code).toBe('not_found');
    expect(await count(`audit_log WHERE outcome = 'ok'`)).toBe(before);
    expect(await count('activities')).toBe(activitiesBefore);
  });

  it('rolls the change back when writing its audit row fails', async () => {
    // Make the next audit insert for this person fail, inside the same transaction as the write.
    await h.db.query(`
      CREATE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.actor = 'leo@acme.test' AND NEW.outcome = 'ok' THEN RAISE EXCEPTION 'audit store unavailable'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION fail_audit();`);
    try {
      const dealId = await openDealOwnedBy(PEOPLE.leo.email);
      const client = await h.connect(PEOPLE.leo);
      const result = await client.callTool({
        name: 'log_activity',
        arguments: { deal_id: dealId, kind: 'note', subject: 'Must roll back' },
      });
      expect(isError(result)).toBe(true);
      expect(await count(`activities WHERE subject = 'Must roll back'`)).toBe(0);
    } finally {
      await h.db.query('DROP TRIGGER fail_audit ON audit_log; DROP FUNCTION fail_audit();');
    }
  });
});

describe('rate limits', () => {
  it('stops a person after the per-minute limit and logs it, without affecting others', async () => {
    const limited = await startHarness({ readsPerMinute: 3, writesPerMinute: 1 });
    try {
      const client = await limited.connect(PEOPLE.leo);
      const reads = [];
      for (let i = 0; i < 4; i += 1) reads.push(await client.callTool({ name: 'pipeline_summary', arguments: {} }));
      expect(reads.slice(0, 3).every((result) => !isError(result))).toBe(true);
      expect(err(reads[3])).toMatchObject({ code: 'rate_limited' });
      expect(err(reads[3]).retry_after_seconds).toBeGreaterThan(0);

      const ava = await limited.connect(PEOPLE.ava);
      expect(isError(await ava.callTool({ name: 'pipeline_summary', arguments: {} }))).toBe(false);

      // Writes have their own, smaller allowance.
      const { rows } = await limited.db.query<{ id: number }>(
        `SELECT d.id FROM deals d JOIN users u ON u.id = d.owner_id WHERE u.email = 'ava@acme.test'
            AND d.stage NOT IN ('won', 'lost') LIMIT 1`,
      );
      const note = { deal_id: rows[0]!.id, kind: 'note', subject: 'Limited' };
      expect(isError(await ava.callTool({ name: 'log_activity', arguments: note }))).toBe(false);
      expect(err(await ava.callTool({ name: 'log_activity', arguments: note })).code).toBe('rate_limited');

      expect(
        (await limited.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE outcome = 'rate_limited'`)).rows[0],
      ).toEqual({ n: 2 });
    } finally {
      await limited.close();
    }
  });

  it('counts a person by their sign-in account, so a missing CRM account cannot dodge the limit', async () => {
    const limited = await startHarness({ readsPerMinute: 2 });
    try {
      const outsider = await limited.connect(PEOPLE.outsider);
      const codes = [];
      for (let i = 0; i < 3; i += 1) {
        codes.push(err(await outsider.callTool({ name: 'pipeline_summary', arguments: {} })).code);
      }
      expect(codes).toEqual(['no_crm_account', 'no_crm_account', 'rate_limited']);
    } finally {
      await limited.close();
    }
  });
});
