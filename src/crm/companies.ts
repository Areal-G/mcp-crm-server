import type { Queryable } from '../db/pool.js';
import { sqlFilter } from '../db/sql.js';
import { decodeCursor, page } from '../platform/cursor.js';
import { notFound } from '../platform/errors.js';
import { recentActivities } from './activities.js';
import { listDeals } from './deals.js';
import { formatUsd, likePattern } from './format.js';
import { CLOSED_STAGES_SQL, type Company, type Contact } from './models.js';

/** Read side of companies. Every person with crm:read sees every account, as in most sales teams. */

const COMPANY_SELECT = `
  SELECT c.id, c.name, c.domain, c.industry, c.country, c.employees,
         json_build_object('id', u.id, 'name', u.full_name, 'email', u.email) AS owner,
         count(d.id)::int AS open_deals,
         coalesce(sum(d.amount_cents), 0)::bigint AS open_cents
    FROM companies c
    JOIN users u ON u.id = c.owner_id
    LEFT JOIN deals d ON d.company_id = c.id AND NOT d.stage = ANY (${CLOSED_STAGES_SQL})`;

interface CompanyRow {
  id: number;
  name: string;
  domain: string | null;
  industry: string;
  country: string;
  employees: number;
  owner: Company['owner'];
  open_deals: number;
  open_cents: number;
}

const toCompany = (row: CompanyRow): Company => ({
  id: row.id,
  name: row.name,
  domain: row.domain,
  industry: row.industry,
  country: row.country,
  employees: row.employees,
  owner: row.owner,
  open_deals: row.open_deals,
  open_pipeline_usd: row.open_cents / 100,
  open_pipeline: formatUsd(row.open_cents),
});

export interface CompanySearch {
  query?: string | undefined;
  industry?: string | undefined;
  country?: string | undefined;
  ownerId?: number | undefined;
  limit: number;
  cursor?: string | undefined;
}

export async function searchCompanies(db: Queryable, search: CompanySearch) {
  const after = decodeCursor(search.cursor, 'text');
  const q = sqlFilter();
  if (search.query) {
    const pattern = q.param(likePattern(search.query));
    q.where(`(c.name ILIKE ${pattern} OR c.domain ILIKE ${pattern})`);
  }
  if (search.industry) q.where(`c.industry ILIKE ${q.param(likePattern(search.industry))}`);
  if (search.country) q.where(`c.country = ${q.param(search.country.toUpperCase())}`);
  if (search.ownerId !== undefined) q.where(`c.owner_id = ${q.param(search.ownerId)}`);
  if (after) q.where(`(c.name, c.id) > (${q.param(after.k)}, ${q.param(after.id)})`);
  const { rows } = await db.query<CompanyRow>(
    `${COMPANY_SELECT}
     ${q.clause()}
     GROUP BY c.id, u.id
     ORDER BY c.name, c.id
     LIMIT ${q.param(search.limit + 1)}`,
    q.params,
  );
  const { items, next_cursor } = page(rows, search.limit, (row) => row.name);
  return { companies: items.map(toCompany), next_cursor };
}

const CONTACTS_SHOWN = 25;
const DEALS_SHOWN = 50;

export async function getCompany(db: Queryable, companyId: number) {
  const { rows } = await db.query<CompanyRow>(`${COMPANY_SELECT} WHERE c.id = $1 GROUP BY c.id, u.id`, [companyId]);
  const company = rows[0];
  if (!company) throw notFound('Company', companyId);
  const [contacts, counts, deals, activities] = await Promise.all([
    db.query<Contact>(
      `SELECT id, full_name AS name, email, job_title, phone FROM contacts
        WHERE company_id = $1 ORDER BY full_name, id LIMIT $2`,
      [companyId, CONTACTS_SHOWN],
    ),
    db.query<{ contacts: number; deals: number }>(
      `SELECT (SELECT count(*) FROM contacts WHERE company_id = $1)::int AS contacts,
              (SELECT count(*) FROM deals WHERE company_id = $1)::int AS deals`,
      [companyId],
    ),
    listDeals(db, { companyId, includeClosed: true, limit: DEALS_SHOWN }),
    recentActivities(db, { companyId, limit: 10 }),
  ]);
  const totals = counts.rows[0] ?? { contacts: 0, deals: 0 };
  return {
    company: toCompany(company),
    contacts: contacts.rows,
    contacts_total: totals.contacts,
    deals: deals.deals,
    deals_total: totals.deals,
    recent_activities: activities,
  };
}
