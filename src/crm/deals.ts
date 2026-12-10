import type { Queryable } from '../db/pool.js';
import { isoUtc, sqlFilter, TODAY_UTC } from '../db/sql.js';
import { decodeCursor, page } from '../platform/cursor.js';
import { invalidInput, notFound } from '../platform/errors.js';
import { recentActivities } from './activities.js';
import { formatUsd, likePattern } from './format.js';
import { CLOSED_STAGES_SQL, isClosed, type Contact, type Deal, type Stage, type StageChange } from './models.js';
import { listTasks } from './tasks.js';

/** Read side of deals. */

const DEAL_COLUMNS = `
  d.id, d.name, d.stage, d.amount_cents, d.expected_close_date, d.version,
  json_build_object('id', c.id, 'name', c.name) AS company,
  json_build_object('id', u.id, 'name', u.full_name, 'email', u.email) AS owner,
  ${isoUtc('d.last_activity_at')} AS last_activity_at,
  CASE WHEN d.last_activity_at IS NULL THEN NULL
       ELSE (${TODAY_UTC} - (d.last_activity_at AT TIME ZONE 'UTC')::date) END AS days_since_activity`;
const DEAL_FROM = `
  FROM deals d
  JOIN companies c ON c.id = d.company_id
  JOIN users u ON u.id = d.owner_id`;

/** No activity since this moment means "gone quiet"; a deal without any activity counts from its creation. */
const QUIET_SINCE = 'coalesce(d.last_activity_at, d.created_at)';

interface DealRow {
  id: number;
  name: string;
  company: Deal['company'];
  stage: Stage;
  amount_cents: number;
  expected_close_date: string;
  owner: Deal['owner'];
  last_activity_at: string | null;
  days_since_activity: number | null;
  version: number;
}

export const toDeal = (row: DealRow): Deal => ({
  id: row.id,
  name: row.name,
  company: row.company,
  stage: row.stage,
  amount_usd: row.amount_cents / 100,
  amount: formatUsd(row.amount_cents),
  expected_close_date: row.expected_close_date,
  owner: row.owner,
  last_activity_at: row.last_activity_at,
  days_since_activity: row.days_since_activity,
  version: row.version,
});

export interface DealFilter {
  stage?: Stage | undefined;
  ownerId?: number | undefined;
  companyId?: number | undefined;
  /** Part of the deal name. */
  query?: string | undefined;
  /** Open deals with no activity for at least this many days (counted from creation when there is none). */
  staleDays?: number | undefined;
  closingOnOrBefore?: string | undefined;
  minAmountCents?: number | undefined;
  includeClosed?: boolean | undefined;
  limit: number;
  cursor?: string | undefined;
}

export async function listDeals(db: Queryable, filter: DealFilter) {
  if (filter.staleDays !== undefined && filter.stage && isClosed(filter.stage)) {
    throw invalidInput('stale_days applies to open deals only; leave out stage or pick an open stage.');
  }
  const after = decodeCursor(filter.cursor, 'date');
  const q = sqlFilter();
  if (filter.stage) q.where(`d.stage = ${q.param(filter.stage)}`);
  else if (!filter.includeClosed) q.where(`NOT d.stage = ANY (${CLOSED_STAGES_SQL})`);
  if (filter.ownerId !== undefined) q.where(`d.owner_id = ${q.param(filter.ownerId)}`);
  if (filter.companyId !== undefined) q.where(`d.company_id = ${q.param(filter.companyId)}`);
  if (filter.query) q.where(`d.name ILIKE ${q.param(likePattern(filter.query))}`);
  if (filter.staleDays !== undefined) {
    q.where(`NOT d.stage = ANY (${CLOSED_STAGES_SQL})`);
    q.where(`${QUIET_SINCE} < now() - make_interval(days => ${q.param(filter.staleDays)})`);
  }
  if (filter.closingOnOrBefore) q.where(`d.expected_close_date <= ${q.param(filter.closingOnOrBefore)}`);
  if (filter.minAmountCents !== undefined) q.where(`d.amount_cents >= ${q.param(filter.minAmountCents)}`);
  if (after) q.where(`(d.expected_close_date, d.id) > (${q.param(after.k)}::date, ${q.param(after.id)})`);
  const { rows } = await db.query<DealRow>(
    `SELECT ${DEAL_COLUMNS} ${DEAL_FROM}
     ${q.clause()}
     ORDER BY d.expected_close_date, d.id
     LIMIT ${q.param(filter.limit + 1)}`,
    q.params,
  );
  const { items, next_cursor } = page(rows, filter.limit, (row) => row.expected_close_date);
  return { deals: items.map(toDeal), next_cursor };
}

/** A deal plus the columns the write side needs. */
export interface DealRecord {
  deal: Deal;
  amountCents: number;
  lostReason: string | null;
  primaryContactId: number | null;
  companyId: number;
  ownerId: number;
}

/** One deal for the write side. `forUpdate` locks the row until the transaction ends. */
export async function getDealRecord(db: Queryable, dealId: number, forUpdate = false): Promise<DealRecord> {
  const { rows } = await db.query<
    DealRow & { lost_reason: string | null; primary_contact_id: number | null; company_id: number; owner_id: number }
  >(
    `SELECT ${DEAL_COLUMNS}, d.lost_reason, d.primary_contact_id, d.company_id, d.owner_id
     ${DEAL_FROM}
     WHERE d.id = $1
     ${forUpdate ? 'FOR UPDATE OF d' : ''}`,
    [dealId],
  );
  const row = rows[0];
  if (!row) throw notFound('Deal', dealId);
  return {
    deal: toDeal(row),
    amountCents: row.amount_cents,
    lostReason: row.lost_reason,
    primaryContactId: row.primary_contact_id,
    companyId: row.company_id,
    ownerId: row.owner_id,
  };
}

export async function getDeal(db: Queryable, dealId: number) {
  const record = await getDealRecord(db, dealId);
  const [contact, history, activities, tasks] = await Promise.all([
    record.primaryContactId === null
      ? Promise.resolve(undefined)
      : db
          .query<Contact>('SELECT id, full_name AS name, email, job_title, phone FROM contacts WHERE id = $1', [
            record.primaryContactId,
          ])
          .then((result) => result.rows[0]),
    db.query<StageChange>(
      `SELECT h.from_stage, h.to_stage, u.full_name AS changed_by, ${isoUtc('h.changed_at')} AS changed_at
         FROM deal_stage_changes h JOIN users u ON u.id = h.changed_by
        WHERE h.deal_id = $1 ORDER BY h.changed_at, h.id`,
      [dealId],
    ),
    recentActivities(db, { dealId, limit: 15 }),
    listTasks(db, { dealId, includeDone: false, limit: 20 }),
  ]);
  return {
    deal: { ...record.deal, lost_reason: record.lostReason },
    primary_contact: contact ?? null,
    stage_history: history.rows,
    recent_activities: activities,
    open_tasks: tasks.tasks,
  };
}
