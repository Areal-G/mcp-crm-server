import type { Queryable } from '../db/pool.js';
import { sqlFilter, TODAY_UTC } from '../db/sql.js';
import { decodeCursor, page } from '../platform/cursor.js';
import type { Task } from './models.js';

/** Read side of tasks: open tasks soonest first, done tasks after them when asked for. */

export interface TaskFilter {
  assigneeId?: number | undefined;
  dealId?: number | undefined;
  includeDone: boolean;
  overdueOnly?: boolean | undefined;
  dueOnOrBefore?: string | undefined;
  limit: number;
  cursor?: string | undefined;
}

export async function listTasks(db: Queryable, filter: TaskFilter) {
  const after = decodeCursor(filter.cursor, 'date');
  const q = sqlFilter();
  if (filter.assigneeId !== undefined) q.where(`t.assignee_id = ${q.param(filter.assigneeId)}`);
  if (filter.dealId !== undefined) q.where(`t.deal_id = ${q.param(filter.dealId)}`);
  if (filter.dueOnOrBefore) q.where(`t.due_date <= ${q.param(filter.dueOnOrBefore)}`);
  if (!filter.includeDone || filter.overdueOnly) q.where('t.completed_at IS NULL');
  if (filter.overdueOnly) q.where(`t.due_date < ${TODAY_UTC}`);
  if (after) q.where(`(t.due_date, t.id) > (${q.param(after.k)}::date, ${q.param(after.id)})`);
  const { rows } = await db.query<Task>(
    `SELECT t.id, t.subject, to_char(t.due_date, 'YYYY-MM-DD') AS due_date,
            (t.completed_at IS NULL AND t.due_date < ${TODAY_UTC}) AS overdue,
            (t.completed_at IS NOT NULL) AS done,
            json_build_object('id', u.id, 'name', u.full_name, 'email', u.email) AS assignee,
            json_build_object('id', c.id, 'name', c.name) AS company,
            CASE WHEN d.id IS NULL THEN NULL ELSE json_build_object('id', d.id, 'name', d.name) END AS deal
       FROM tasks t
       JOIN users u ON u.id = t.assignee_id
       JOIN companies c ON c.id = t.company_id
       LEFT JOIN deals d ON d.id = t.deal_id
      ${q.clause()}
      ORDER BY t.due_date, t.id
      LIMIT ${q.param(filter.limit + 1)}`,
    q.params,
  );
  const { items, next_cursor } = page(rows, filter.limit, (row) => row.due_date);
  return { tasks: items, next_cursor };
}
