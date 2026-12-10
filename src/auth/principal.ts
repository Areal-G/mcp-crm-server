import { forbidden } from '../platform/errors.js';

/** What a signed-in person may do. Roles come from the identity provider; scopes from the token the client got. */
export type Role = 'viewer' | 'rep' | 'manager';

export const SCOPES = {
  read: 'crm:read',
  write: 'crm:write',
  audit: 'crm:audit',
} as const;
export type Scope = (typeof SCOPES)[keyof typeof SCOPES];

/** The caller of one request, after the token was verified and matched to a CRM user. */
export interface Principal {
  userId: number;
  email: string;
  name: string;
  role: Role;
  /** Granted to the client for this token. A tool needs the scope AND a role that allows the action. */
  scopes: ReadonlySet<string>;
  /** Token subject (stable id at the identity provider). */
  subject: string;
  /** OAuth client the person used (Claude, ChatGPT, the CLI...). */
  clientId: string;
}

/** Identity-provider role names, highest first. A person with several roles gets the highest. */
const ROLE_CLAIMS: readonly [string, Role][] = [
  ['crm-manager', 'manager'],
  ['crm-rep', 'rep'],
  ['crm-viewer', 'viewer'],
];

export function roleFromClaims(roles: readonly string[]): Role | undefined {
  return ROLE_CLAIMS.find(([claim]) => roles.includes(claim))?.[1];
}

export function requireScope(principal: Principal, scope: Scope): void {
  if (!principal.scopes.has(scope)) {
    throw forbidden(`This connection was not granted ${scope}. Reconnect and approve that permission.`);
  }
}

/** Writes need the write scope and a role above viewer. */
export function requireWriter(principal: Principal): void {
  requireScope(principal, SCOPES.write);
  if (principal.role === 'viewer') throw forbidden('Viewers can read the CRM but not change it.');
}

/** Reps change only what they own; managers change anything. */
export function requireOwnerOrManager(principal: Principal, ownerId: number, what: string): void {
  requireWriter(principal);
  if (principal.role !== 'manager' && ownerId !== principal.userId) {
    throw forbidden(`Only the owner of this ${what} or a sales manager can change it.`);
  }
}

/** What a role may see at all. Tools outside this set are not listed for the person (scopes are checked later). */
export function visibleKinds(role: Role): { write: boolean; audit: boolean } {
  return { write: role !== 'viewer', audit: role === 'manager' };
}
