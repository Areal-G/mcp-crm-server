import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { SCOPES } from '../../auth/principal.js';
import { findUserByEmail } from '../../crm/users.js';
import { AUDIT_OUTCOMES, recentAudit } from '../../platform/audit.js';
import { forbidden, invalidInput } from '../../platform/errors.js';
import type { ServerDeps } from '../deps.js';
import { registerCrmTool } from '../runner.js';
import { Limit, plural } from '../schemas.js';

const AuditEvent = z.object({
  id: z.number(),
  occurred_at: z.string(),
  who: z.string(),
  client: z.string(),
  operation: z.string().describe('Tool name, or resource:<uri>'),
  arguments: z.record(z.string(), z.unknown()).describe('Free text is stored as length and fingerprint only'),
  outcome: z.enum(AUDIT_OUTCOMES),
  error: z.string().nullable(),
  correlation_id: z.string().nullable().describe('Shared by the preview and the apply of one confirmed change'),
  duration_ms: z.number(),
});

export function registerAuditTool(server: McpServer, deps: ServerDeps): void {
  registerCrmTool(server, deps, {
    name: 'recent_audit_events',
    title: 'Recent audit events',
    kind: 'read',
    scope: SCOPES.audit,
    description:
      'Managers only. The latest calls made through this server: who, from which app, which tool or resource, ' +
      'with what arguments, and the outcome (ok, denied, error, confirmation_requested, cancelled, replayed, ' +
      'rate_limited).',
    input: z.object({
      user_email: z.email().optional(),
      operation: z.string().max(80).optional().describe('A tool name, e.g. update_deal'),
      outcome: z.enum(AUDIT_OUTCOMES).optional(),
      limit: Limit,
    }),
    output: z.object({ events: z.array(AuditEvent) }),
    async run(args, { principal }) {
      if (principal.role !== 'manager') throw forbidden('Only sales managers can read the audit log.');
      let userId: number | undefined;
      if (args.user_email) {
        const user = await findUserByEmail(deps.db, args.user_email);
        if (!user) throw invalidInput(`No CRM user has the email ${args.user_email}. See list_team_members.`);
        userId = user.id;
      }
      const data = await recentAudit(deps.db, { ...args, userId });
      return { type: 'ok', text: `${plural(data.events.length, 'audit event')}.`, data };
    },
  });
}
