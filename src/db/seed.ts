import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isoDay } from '../crm/format.js';
import { STAGES } from '../crm/models.js';
import { inTransaction, onlyRow, type Db } from './pool.js';

const OPEN_STAGES = STAGES.filter((stage) => stage !== 'won' && stage !== 'lost');

/**
 * Demo data for a fictional B2B software company (Acme) and its customers. Every company, person and address
 * is made up; domains use the reserved `.example` TLD. Deterministic: the same seed and "today" always produce
 * the same rows, so tests and evals can name records.
 */

export const DEMO_USERS = [
  { email: 'maya@acme.test', fullName: 'Maya Chen', title: 'Head of Sales' },
  { email: 'leo@acme.test', fullName: 'Leo Park', title: 'Account Executive' },
  { email: 'ava@acme.test', fullName: 'Ava Romero', title: 'Account Executive' },
  { email: 'nina@acme.test', fullName: 'Nina Patel', title: 'Revenue Analyst' },
] as const;

const COMPANIES = [
  ['Northwind Logistics', 'Logistics', 'US', 850],
  ['Bluepeak Analytics', 'Software', 'US', 120],
  ['Harborline Foods', 'Food & Beverage', 'CA', 2300],
  ['Kestrel Health Partners', 'Healthcare', 'US', 640],
  ['Orchid Lane Retail', 'Retail', 'GB', 1900],
  ['Granite Ridge Construction', 'Construction', 'US', 410],
  ['Silverleaf Insurance', 'Insurance', 'DE', 3100],
  ['Tidewater Energy', 'Energy', 'NO', 1250],
  ['Lumen Street Media', 'Media', 'US', 95],
  ['Cobalt Freight Systems', 'Logistics', 'NL', 720],
  ['Maple & Finch Legal', 'Legal', 'CA', 180],
  ['Aster Biotech', 'Biotech', 'CH', 260],
  ['Redwood Learning Group', 'Education', 'US', 540],
  ['Quartz Payments', 'Fintech', 'GB', 330],
  ['Sunbeam Hospitality', 'Hospitality', 'ES', 1450],
  ['Ironbridge Manufacturing', 'Manufacturing', 'DE', 2750],
  ['Pinecrest Property Group', 'Real Estate', 'US', 210],
  ['Vela Mobility', 'Automotive', 'FR', 1600],
  ['Brightwater Utilities', 'Utilities', 'AU', 980],
  ['Summit Outdoor Co', 'Retail', 'US', 390],
  ['Oakhurst Capital', 'Financial Services', 'US', 150],
  ['Nimbus Cloudworks', 'Software', 'IE', 75],
  ['Coral Bay Pharmacy', 'Healthcare', 'AU', 430],
  ['Falcon Aerospace Parts', 'Aerospace', 'US', 1100],
  ['Willow Creek Dairy', 'Food & Beverage', 'NZ', 280],
  ['Atlas Telecom', 'Telecommunications', 'SE', 4200],
  ['Juniper Design Studio', 'Professional Services', 'US', 40],
  ['Stonegate Security', 'Security', 'GB', 560],
  ['Riverstone Hotels', 'Hospitality', 'IT', 870],
  ['Evergreen Recycling', 'Environmental', 'CA', 310],
] as const;

const FIRST_NAMES = [
  'Olivia',
  'Liam',
  'Emma',
  'Noah',
  'Sofia',
  'Lucas',
  'Mia',
  'Ethan',
  'Hannah',
  'Mateo',
  'Grace',
  'Daniel',
  'Chloe',
  'Samuel',
  'Isla',
  'Oscar',
  'Zara',
  'Felix',
  'Leah',
  'Hugo',
  'Ruby',
  'Adam',
  'Elena',
  'Jonas',
];
const LAST_NAMES = [
  'Bennett',
  'Okafor',
  'Lindqvist',
  'Moreau',
  'Tanaka',
  'Rossi',
  'Novak',
  'Fischer',
  'Reyes',
  'Sato',
  'Walsh',
  'Haddad',
  'Kowalski',
  'Nguyen',
  'Brennan',
  'Silva',
  'Andersen',
  'Dubois',
  'Kim',
  'Murphy',
  'Costa',
  'Varga',
];
const JOB_TITLES = [
  'Chief Operating Officer',
  'VP Operations',
  'Head of IT',
  'Procurement Manager',
  'Finance Director',
  'Head of Data',
  'Operations Manager',
  'CTO',
  'Head of Customer Success',
  'IT Manager',
];
const DEAL_PRODUCTS = [
  'Analytics platform',
  'Fleet tracking rollout',
  'Data warehouse migration',
  'Annual support renewal',
  'Forecasting module',
  'Customer portal',
  'Reporting add-on',
  'Integration package',
  'Seat expansion',
  'Compliance dashboard',
];
const ACTIVITY_SUBJECTS: Record<'note' | 'call' | 'meeting' | 'email', readonly string[]> = {
  call: ['Discovery call', 'Pricing call', 'Follow-up call', 'Check-in call', 'Call about security questions'],
  meeting: ['Product demo', 'On-site workshop', 'Negotiation meeting', 'Kick-off planning', 'Executive review'],
  email: ['Sent proposal', 'Sent revised quote', 'Shared case study', 'Answered security questionnaire'],
  note: ['Budget approved for Q1', 'Champion moving teams', 'Competitor also in the running', 'Legal review started'],
};
const TASK_SUBJECTS = [
  'Send revised proposal',
  'Book demo with IT team',
  'Follow up on security review',
  'Prepare contract draft',
  'Confirm budget owner',
  'Share onboarding plan',
  'Check in after pilot',
];
const LOST_REASONS = ['Chose a competitor', 'No budget this year', 'Project cancelled', 'Went with in-house build'];

/** mulberry32: a tiny seeded PRNG, so the data is the same on every run. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function addDays(day: Date, days: number): Date {
  return new Date(day.getTime() + days * 86_400_000);
}

export interface SeedOptions {
  /** The day the data is relative to; defaults to the current UTC date. */
  today?: Date;
  seed?: number;
}

export interface SeedSummary {
  users: number;
  companies: number;
  contacts: number;
  deals: number;
  activities: number;
  tasks: number;
}

/** Inserts the demo data. Refuses to run on a database that already has companies. */
export async function seed(db: Db, options: SeedOptions = {}): Promise<SeedSummary> {
  const random = rng(options.seed ?? 20_261_210);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const between = (low: number, high: number): number => low + Math.floor(random() * (high - low + 1));
  const today = new Date(`${isoDay(options.today ?? new Date())}T12:00:00Z`);

  return inTransaction(db, async (client) => {
    const existing = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM companies');
    if ((existing.rows[0]?.n ?? 0) > 0) throw new Error('The database already has CRM data; seed refuses to mix.');

    const userIds: number[] = [];
    for (const user of DEMO_USERS) {
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO users (email, full_name, title) VALUES ($1, $2, $3)
         ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name RETURNING id`,
        [user.email, user.fullName, user.title],
      );
      userIds.push(onlyRow({ rows }).id);
    }
    // Maya (manager) and Nina (viewer) own no accounts; Leo and Ava split them.
    const [, leoId, avaId] = userIds;
    if (leoId === undefined || avaId === undefined) throw new Error('demo reps missing');
    const summary: SeedSummary = {
      users: userIds.length,
      companies: 0,
      contacts: 0,
      deals: 0,
      activities: 0,
      tasks: 0,
    };

    for (const [index, [name, industry, country, employees]] of COMPANIES.entries()) {
      const ownerId = index % 2 === 0 ? leoId : avaId;
      const domain = `${name
        .toLowerCase()
        .replace(/&/g, 'and')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')}.example`;
      const company = await client.query<{ id: number }>(
        `INSERT INTO companies (name, domain, industry, employees, country, owner_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [name, domain, industry, employees, country, ownerId, addDays(today, -between(200, 700))],
      );
      const companyId = onlyRow(company).id;
      summary.companies += 1;

      const contactIds: number[] = [];
      const usedNames = new Set<string>();
      for (let c = 0, count = between(2, 4); c < count; c += 1) {
        let first = pick(FIRST_NAMES);
        let last = pick(LAST_NAMES);
        while (usedNames.has(`${first} ${last}`)) {
          first = pick(FIRST_NAMES);
          last = pick(LAST_NAMES);
        }
        usedNames.add(`${first} ${last}`);
        const contact = await client.query<{ id: number }>(
          `INSERT INTO contacts (company_id, full_name, email, job_title, phone) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [
            companyId,
            `${first} ${last}`,
            `${first}.${last}@${domain}`.toLowerCase(),
            pick(JOB_TITLES),
            `+1 555 01${String(between(0, 99)).padStart(2, '0')}`,
          ],
        );
        contactIds.push(onlyRow(contact).id);
        summary.contacts += 1;
      }

      for (let d = 0, count = between(1, 3); d < count; d += 1) {
        const roll = random();
        const stage: (typeof STAGES)[number] =
          roll < 0.14
            ? 'lead'
            : roll < 0.34
              ? 'qualified'
              : roll < 0.56
                ? 'proposal'
                : roll < 0.72
                  ? 'negotiation'
                  : roll < 0.88
                    ? 'won'
                    : 'lost';
        const closed = stage === 'won' || stage === 'lost';
        const amountCents = between(8, 180) * 100_000 + between(0, 9) * 10_000;
        const created = addDays(today, -between(40, 200));
        const closedAt = closed ? addDays(today, -between(3, 35)) : null;
        const expectedClose = closedAt ?? addDays(today, between(-12, 110));
        const contactId = pick(contactIds);
        const deal = await client.query<{ id: number }>(
          `INSERT INTO deals (company_id, primary_contact_id, owner_id, name, stage, amount_cents, expected_close_date,
                              lost_reason, closed_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10) RETURNING id`,
          [
            companyId,
            contactId,
            ownerId,
            `${name}: ${DEAL_PRODUCTS[(index + d * 3) % DEAL_PRODUCTS.length] ?? 'Platform licence'}`,
            stage,
            amountCents,
            isoDay(expectedClose),
            stage === 'lost' ? pick(LOST_REASONS) : null,
            closedAt,
            created,
          ],
        );
        const dealId = onlyRow(deal).id;
        summary.deals += 1;

        // The path the deal took: up through the open stages, then (for closed deals) won or lost.
        const reached = closed ? between(1, OPEN_STAGES.length) : OPEN_STAGES.indexOf(stage) + 1;
        const path: (typeof STAGES)[number][] = [...OPEN_STAGES.slice(0, reached)];
        if (stage === 'won') path.splice(0, path.length, ...OPEN_STAGES, 'won');
        else if (closed) path.push(stage);
        const end = closedAt ?? addDays(today, -between(1, 10));
        const step = (end.getTime() - created.getTime()) / Math.max(1, path.length - 1);
        let previous: string | null = null;
        for (const [position, toStage] of path.entries()) {
          await client.query(
            `INSERT INTO deal_stage_changes (deal_id, from_stage, to_stage, changed_by, changed_at)
             VALUES ($1, $2, $3, $4, $5)`,
            [dealId, previous, toStage, ownerId, new Date(created.getTime() + position * step)],
          );
          previous = toStage;
        }

        // Most open deals had contact recently; about one in four has gone quiet for 3+ weeks. Closed deals had
        // their last activity around the day they closed.
        const quiet = !closed && random() < 0.28;
        const newest = closedAt
          ? addDays(closedAt, -between(0, 4))
          : addDays(today, quiet ? -between(22, 60) : -between(0, 12));
        let lastActivity = null as Date | null;
        for (let a = 0, count = between(1, 6); a < count; a += 1) {
          const kind = pick(['call', 'meeting', 'email', 'note'] as const);
          const occurred = addDays(newest, -a * between(4, 12));
          if (occurred < created) break;
          await client.query(
            `INSERT INTO activities (company_id, deal_id, contact_id, author_id, kind, subject, body, occurred_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [companyId, dealId, contactId, ownerId, kind, pick(ACTIVITY_SUBJECTS[kind]), null, occurred],
          );
          if (!lastActivity || occurred > lastActivity) lastActivity = occurred;
          summary.activities += 1;
        }
        await client.query('UPDATE deals SET last_activity_at = $2 WHERE id = $1', [dealId, lastActivity]);

        if (!closed && random() < 0.7) {
          const due = addDays(today, between(-6, 14));
          const done = random() < 0.25;
          await client.query(
            `INSERT INTO tasks (company_id, deal_id, assignee_id, created_by, subject, due_date, completed_at)
             VALUES ($1, $2, $3, $3, $4, $5, $6)`,
            [companyId, dealId, ownerId, pick(TASK_SUBJECTS), isoDay(due), done ? addDays(today, -1) : null],
          );
          summary.tasks += 1;
        }
      }
    }
    return summary;
  });
}

// `tsx src/db/seed.ts [--if-empty]`, after migrating. Demo data only: refuses unless SEED_DEMO_DATA=true.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { createPool } = await import('./pool.js');
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  if (process.env.SEED_DEMO_DATA !== 'true') {
    console.error('SEED_DEMO_DATA is not "true": not adding demo data.');
    process.exit(0);
  }
  const db = createPool(url);
  try {
    const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM companies');
    if ((rows[0]?.n ?? 0) > 0 && process.argv.includes('--if-empty')) {
      console.error('Demo data already present; nothing to seed.');
    } else {
      const today = process.env.SEED_TODAY ? new Date(`${process.env.SEED_TODAY}T12:00:00Z`) : undefined;
      const summary = await seed(db, today ? { today } : {});
      console.error(`Seeded: ${JSON.stringify(summary)}`);
    }
  } finally {
    await db.end();
  }
}
