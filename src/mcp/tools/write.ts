import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { logActivity } from '../../crm/changes/activity.js';
import { createDeal } from '../../crm/changes/deal.js';
import { completeTask, createTask } from '../../crm/changes/task.js';
import { runWrite } from '../../crm/changes/write.js';
import { dollarsToCents } from '../../crm/format.js';
import { ACTIVITY_KINDS, Deal, Person, Ref } from '../../crm/models.js';
import { quote } from '../../platform/text.js';
import type { ServerDeps } from '../deps.js';
import { registerCrmTool, writeCallFor } from '../runner.js';
import { AmountUsd, IdempotencyKey, Id, IsoDate, StageEnum } from '../schemas.js';

/**
 * Additive writes: they add a record or mark a task done, and remove nothing, so they run without a confirmation
 * step. They are still permission-checked, rate-limited, audited in the same transaction, and idempotent when given
 * a key.
 */

export function registerWriteTools(server: McpServer, deps: ServerDeps): void {
  const { db } = deps;

  registerCrmTool(server, deps, {
    name: 'create_deal',
    title: 'Create deal',
    kind: 'write',
    annotations: { destructiveHint: false, idempotentHint: false },
    description:
      'Open a new deal on a company, in an open stage (default lead). Reps open deals on accounts they own, for ' +
      'themselves; managers on any account, for anyone by email. Close deals later with update_deal.',
    input: z.object({
      company_id: Id,
      name: z.string().trim().min(1).max(200),
      amount_usd: AmountUsd,
      expected_close_date: IsoDate,
      stage: StageEnum.default('lead'),
      primary_contact_id: Id.optional().describe('A contact at the same company'),
      owner_email: z.email().optional().describe('Managers only; default is the signed-in person'),
      idempotency_key: IdempotencyKey,
    }),
    output: z.object({ deal: Deal }),
    async run(args, call) {
      const { result, replayed } = await runWrite(db, writeCallFor(call, args.idempotency_key), async (client) => ({
        deal: await createDeal(client, call.principal, {
          companyId: args.company_id,
          name: args.name,
          amountCents: dollarsToCents(args.amount_usd),
          expectedCloseDate: args.expected_close_date,
          stage: args.stage,
          primaryContactId: args.primary_contact_id,
          ownerEmail: args.owner_email,
        }),
      }));
      const { deal } = result;
      return {
        type: 'ok',
        text: `${replayed ? 'Already created' : 'Created'} deal ${quote(deal.name)} (${deal.amount}, ${deal.stage}) for ${deal.owner.name}.`,
        data: result,
        outcome: replayed ? 'replayed' : 'ok',
      };
    },
  });

  registerCrmTool(server, deps, {
    name: 'log_activity',
    title: 'Log activity',
    kind: 'write',
    annotations: { destructiveHint: false, idempotentHint: false },
    description:
      'Record a call, meeting, email or note that already happened (up to 90 days ago), on a deal (preferred) or ' +
      "a company. Moves the deal's last activity date forward. Reps log on their own accounts; managers on any.",
    input: z.object({
      deal_id: Id.optional(),
      company_id: Id.optional().describe('Use when the activity is not about a specific deal'),
      contact_id: Id.optional().describe('The customer contact involved, if any, at the same company'),
      kind: z.enum(ACTIVITY_KINDS),
      subject: z.string().trim().min(1).max(200),
      body: z.string().trim().max(5000).optional().describe('Details or notes'),
      occurred_at: z.iso.datetime({ offset: true }).optional().describe('When it happened (ISO 8601); default now'),
      idempotency_key: IdempotencyKey,
    }),
    output: z.object({
      activity: z.object({
        id: z.number(),
        kind: z.enum(ACTIVITY_KINDS),
        subject: z.string(),
        occurred_at: z.string(),
        company: Ref,
        deal_id: z.number().nullable(),
      }),
    }),
    async run(args, call) {
      const { idempotency_key, ...input } = args;
      const { result, replayed } = await runWrite(db, writeCallFor(call, idempotency_key), (client) =>
        logActivity(client, call.principal, input),
      );
      const { activity } = result;
      return {
        type: 'ok',
        text: `${replayed ? 'Already logged' : 'Logged'} ${activity.kind} ${quote(activity.subject)} on ${activity.company.name}.`,
        data: result,
        outcome: replayed ? 'replayed' : 'ok',
      };
    },
  });

  registerCrmTool(server, deps, {
    name: 'create_task',
    title: 'Create task',
    kind: 'write',
    annotations: { destructiveHint: false, idempotentHint: false },
    description:
      'Create a follow-up task on a deal or company, due today or later (within a year). Reps create tasks for ' +
      'themselves on their own accounts; managers can assign them to anyone active, by email.',
    input: z.object({
      deal_id: Id.optional(),
      company_id: Id.optional(),
      subject: z.string().trim().min(1).max(200),
      due_date: IsoDate,
      assignee_email: z.email().optional().describe('Managers only; default is the signed-in person'),
      idempotency_key: IdempotencyKey,
    }),
    output: z.object({
      task: z.object({
        id: z.number(),
        subject: z.string(),
        due_date: z.string(),
        assignee: Person,
        company: Ref,
        deal_id: z.number().nullable(),
      }),
    }),
    async run(args, call) {
      const { idempotency_key, ...input } = args;
      const { result, replayed } = await runWrite(db, writeCallFor(call, idempotency_key), (client) =>
        createTask(client, call.principal, input),
      );
      const { task } = result;
      return {
        type: 'ok',
        text: `${replayed ? 'Already created' : 'Created'} task ${quote(task.subject)} for ${task.assignee.name}, due ${task.due_date}.`,
        data: result,
        outcome: replayed ? 'replayed' : 'ok',
      };
    },
  });

  registerCrmTool(server, deps, {
    name: 'complete_task',
    title: 'Complete task',
    kind: 'write',
    annotations: { destructiveHint: false, idempotentHint: true },
    description: 'Mark a task done. Completing a task that is already done changes nothing and says so.',
    input: z.object({ task_id: Id }),
    output: z.object({
      task: z.object({ id: z.number(), subject: z.string(), completed_at: z.string() }),
      already_done: z.boolean(),
    }),
    async run({ task_id }, call) {
      const { result } = await runWrite(db, writeCallFor(call, undefined), (client) =>
        completeTask(client, call.principal, task_id),
      );
      return {
        type: 'ok',
        text: result.already_done
          ? `${quote(result.task.subject)} was already done.`
          : `Marked ${quote(result.task.subject)} done.`,
        data: result,
      };
    },
  });
}
