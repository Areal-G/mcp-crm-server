import type { Queryable } from '../db/pool.js';
import { isoUtc, isoUtcExact, sqlFilter } from '../db/sql.js';
import { decodeCursor, page } from '../platform/cursor.js';
import { truncate } from '../platform/text.js';
import type { Activity, ActivityKind, Ref } from './models.js';

/** Read side of activities. Bodies are free text people wrote; list views cut them short. */

interface ActivityRow {
  id: number;
  kind: ActivityKind;
  subject: string;
  body: string | null;
  occurred_at: string;
  /** occurred_at to the microsecond, for the cursor. */
  occurred_key: string;
  author: string;
  company: Ref;
  deal_id: number | null;
  contact: string | null;
}

const ACTIVITY_SELECT = `
  SELECT a.id, a.kind, a.subject, a.body, a.deal_id, ${isoUtc('a.occurred_at')} AS occurred_at,
         ${isoUtcExact('a.occurred_at')} AS occurred_key,
         u.full_name AS author, ct.full_name AS contact,
         json_build_object('id', c.id, 'name', c.name) AS company
    FROM activities a
    JOIN users u ON u.id = a.author_id
    JOIN companies c ON c.id = a.company_id
    LEFT JOIN contacts ct ON ct.id = a.contact_id`;

const toActivity =
  (maxBody: number) =>
  (row: ActivityRow): Activity => {
    const body = row.body === null ? null : truncate(row.body, maxBody);
    return {
      id: row.id,
      kind: row.kind,
      subject: row.subject,
      body: body?.text ?? null,
      body_truncated: body?.truncated ?? false,
      occurred_at: row.occurred_at,
      author: row.author,
      company: row.company,
      deal_id: row.deal_id,
      contact: row.contact,
    };
  };

/** The latest activities on a deal or company, for detail views. */
export async function recentActivities(
  db: Queryable,
  filter: { companyId?: number; dealId?: number; limit: number },
): Promise<Activity[]> {
  const column = filter.dealId !== undefined ? 'a.deal_id' : 'a.company_id';
  const { rows } = await db.query<ActivityRow>(
    `${ACTIVITY_SELECT}
      WHERE ${column} = $1
      ORDER BY a.occurred_at DESC, a.id DESC
      LIMIT $2`,
    [filter.dealId ?? filter.companyId, filter.limit],
  );
  return rows.map(toActivity(300));
}

export interface ActivityFilter {
  dealId?: number | undefined;
  companyId?: number | undefined;
  authorId?: number | undefined;
  kind?: ActivityKind | undefined;
  /** Only activities on or after this day (UTC). */
  since?: string | undefined;
  limit: number;
  cursor?: string | undefined;
}

/** Activities newest first, with longer bodies than the detail views. */
export async function listActivities(db: Queryable, filter: ActivityFilter) {
  const after = decodeCursor(filter.cursor, 'timestamp');
  const q = sqlFilter();
  if (filter.dealId !== undefined) q.where(`a.deal_id = ${q.param(filter.dealId)}`);
  if (filter.companyId !== undefined) q.where(`a.company_id = ${q.param(filter.companyId)}`);
  if (filter.authorId !== undefined) q.where(`a.author_id = ${q.param(filter.authorId)}`);
  if (filter.kind) q.where(`a.kind = ${q.param(filter.kind)}`);
  if (filter.since) q.where(`a.occurred_at >= ${q.param(filter.since)}::date`);
  if (after) q.where(`(a.occurred_at, a.id) < (${q.param(after.k)}::timestamptz, ${q.param(after.id)})`);
  const { rows } = await db.query<ActivityRow>(
    `${ACTIVITY_SELECT}
     ${q.clause()}
     ORDER BY a.occurred_at DESC, a.id DESC
     LIMIT ${q.param(filter.limit + 1)}`,
    q.params,
  );
  const { items, next_cursor } = page(rows, filter.limit, (row) => row.occurred_key);
  return { activities: items.map(toActivity(1000)), next_cursor };
}
