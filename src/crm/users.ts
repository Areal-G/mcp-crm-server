import type { Principal } from '../auth/principal.js';
import type { Queryable } from '../db/pool.js';
import { likePattern } from './format.js';
import { invalidInput } from '../platform/errors.js';
import type { Person, TeamMember } from './models.js';

export interface UserRow extends Person {
  title: string;
  active: boolean;
  idp_subject: string | null;
}

export async function findUserByEmail(db: Queryable, email: string): Promise<UserRow | undefined> {
  const { rows } = await db.query<UserRow>(
    'SELECT id, email, full_name AS name, title, active, idp_subject FROM users WHERE email = $1',
    [email.trim().toLowerCase()],
  );
  return rows[0];
}

/**
 * Links a CRM user to the identity-provider account that first signs in with its email, and refuses any other
 * account afterwards. A reused or re-created email address therefore cannot inherit someone's deals and history.
 * Returns false when the user is already linked to a different subject.
 */
export async function bindIdentity(db: Queryable, user: UserRow, subject: string): Promise<boolean> {
  if (user.idp_subject !== null) return user.idp_subject === subject;
  const { rows } = await db.query<{ idp_subject: string }>(
    `UPDATE users SET idp_subject = coalesce(idp_subject, $2) WHERE id = $1 RETURNING idp_subject`,
    [user.id, subject],
  );
  return rows[0]?.idp_subject === subject;
}

export async function listTeamMembers(db: Queryable, query: string | undefined): Promise<TeamMember[]> {
  const { rows } = await db.query<TeamMember>(
    `SELECT id, full_name AS name, email, title FROM users
      WHERE active AND ($1::text IS NULL OR full_name ILIKE $1 OR email ILIKE $1)
      ORDER BY full_name, id`,
    [query ? likePattern(query) : null],
  );
  return rows;
}

/**
 * Who a "person" argument means: "me", a teammate's email, or (when `allowAll`) "all" / nothing for everyone.
 * Returns the person, or undefined for everyone.
 */
export async function resolvePerson(
  db: Queryable,
  principal: Principal,
  value: string | undefined,
): Promise<Person | undefined> {
  const text = value?.trim().toLowerCase();
  if (!text || text === 'all') return undefined;
  if (text === 'me') return { id: principal.userId, name: principal.name, email: principal.email };
  const user = await findUserByEmail(db, text);
  if (!user) {
    throw invalidInput(`No CRM user has the email ${text}. Use "me", "all", or an email from list_team_members.`);
  }
  return { id: user.id, name: user.name, email: user.email };
}
