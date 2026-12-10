import type { Queryable } from '../db/pool.js';
import { sqlFilter } from '../db/sql.js';
import { decodeCursor, page } from '../platform/cursor.js';
import { invalidInput } from '../platform/errors.js';
import { likePattern } from './format.js';
import type { Contact, Ref } from './models.js';

export async function searchContacts(
  db: Queryable,
  search: { query?: string | undefined; companyId?: number | undefined; limit: number; cursor?: string | undefined },
) {
  if (!search.query && search.companyId === undefined) {
    throw invalidInput('Give a name or email to search for, or a company_id.');
  }
  const after = decodeCursor(search.cursor, 'text');
  const q = sqlFilter();
  if (search.query) {
    const pattern = q.param(likePattern(search.query));
    q.where(`(ct.full_name ILIKE ${pattern} OR ct.email ILIKE ${pattern})`);
  }
  if (search.companyId !== undefined) q.where(`ct.company_id = ${q.param(search.companyId)}`);
  if (after) q.where(`(ct.full_name, ct.id) > (${q.param(after.k)}, ${q.param(after.id)})`);
  const { rows } = await db.query<Contact & { company: Ref }>(
    `SELECT ct.id, ct.full_name AS name, ct.email, ct.job_title, ct.phone,
            json_build_object('id', c.id, 'name', c.name) AS company
       FROM contacts ct JOIN companies c ON c.id = ct.company_id
      ${q.clause()}
      ORDER BY ct.full_name, ct.id
      LIMIT ${q.param(search.limit + 1)}`,
    q.params,
  );
  const { items, next_cursor } = page(rows, search.limit, (row) => row.name);
  return { contacts: items, next_cursor };
}

/** The contact's company, or undefined when the contact does not exist. */
export async function contactCompany(db: Queryable, contactId: number): Promise<Ref | undefined> {
  const { rows } = await db.query<Ref>(
    `SELECT c.id, c.name FROM contacts ct JOIN companies c ON c.id = ct.company_id WHERE ct.id = $1`,
    [contactId],
  );
  return rows[0];
}
