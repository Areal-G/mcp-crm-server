import { randomUUID } from 'node:crypto';
import { acceptedContent, inputRequired, inputResponse, type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { Queryable } from '../../db/pool.js';
import {
  applyDealUpdate,
  assertVersion,
  planDealUpdate,
  type DealChangeInput,
  type DealPlan,
} from '../../crm/changes/deal.js';
import { priorResult, runWrite, type WriteCall } from '../../crm/changes/write.js';
import { getDealRecord } from '../../crm/deals.js';
import { dollarsToCents } from '../../crm/format.js';
import { Deal } from '../../crm/models.js';
import { argumentsHash, CONFIRMATION_TTL_SECONDS } from '../../platform/confirmation.js';
import { AppError, forbidden } from '../../platform/errors.js';
import { clientCanElicit, CONFIRM_WINDOW_MS, type ConfirmState } from '../deps.js';
import { registerCrmTool, writeCallFor, type ToolCall, type ToolReply } from '../runner.js';
import { AmountUsd, Id, IdempotencyKey, IsoDate, StageEnum } from '../schemas.js';

/**
 * update_deal changes data people forecast and get paid on, so it never applies a change the person has not
 * confirmed:
 *
 *  1. If the client can show a form (MCP elicitation), the tool answers `input_required` with a plain-language
 *     summary and a yes/no question. The client asks the person and calls again with the answer. Signed request
 *     state carries the previewed deal version, the caller and a hash of the arguments, so the confirmed change is
 *     exactly the previewed one, by the same person in the same app, and cannot land on top of a newer edit.
 *  2. Otherwise, with CONFIRMATION_MODE=token_fallback, it returns the same preview with a single-use confirmation
 *     token (see platform/confirmation.ts). With the default elicitation_only it refuses.
 */

const TOOL = 'update_deal';
const ConfirmAnswer = z.object({ confirm: z.boolean().describe('Apply this change') });

const Input = z.object({
  deal_id: Id,
  stage: StageEnum.optional(),
  amount_usd: AmountUsd.optional().describe('New deal value in US dollars'),
  expected_close_date: IsoDate.optional().describe('Required when reopening a won or lost deal'),
  lost_reason: z.string().trim().min(3).max(300).optional().describe('Required when stage is lost'),
  confirmation_token: z
    .string()
    .max(1000)
    .optional()
    .describe('Only when a previous call returned status "confirmation_required" and the person said yes'),
  idempotency_key: IdempotencyKey,
});
type Input = z.infer<typeof Input>;

const Change = z.object({ field: z.string(), from: z.string().nullable(), to: z.string().nullable() });
const Output = z.object({
  status: z.enum(['updated', 'confirmation_required', 'cancelled']),
  summary: z.string(),
  changes: z.array(Change),
  deal: Deal.nullable(),
  confirmation_token: z.string().nullable(),
  expires_at: z.string().nullable(),
});
type Output = z.infer<typeof Output>;
/** What the write stores for idempotent replays. */
interface Applied {
  summary: string;
  changes: DealPlan['changes'];
  deal: z.infer<typeof Deal>;
}

function changeFrom(args: Input): DealChangeInput {
  return {
    stage: args.stage,
    amountCents: args.amount_usd === undefined ? undefined : dollarsToCents(args.amount_usd),
    expectedCloseDate: args.expected_close_date,
    lostReason: args.lost_reason,
  };
}

export function registerUpdateDeal(server: McpServer, deps: Parameters<typeof registerCrmTool>[1]): void {
  registerCrmTool(server, deps, {
    name: TOOL,
    title: 'Update deal',
    kind: 'write',
    annotations: { destructiveHint: true, idempotentHint: false },
    description:
      "Change a deal's stage, amount, expected close date or lost reason. Read the deal with get_deal first. The " +
      'person is always asked to confirm: their app shows them the change, or this tool returns status ' +
      '"confirmation_required" with a summary. In that case show the summary to the person, and only if they agree ' +
      "call update_deal again with the same arguments plus confirmation_token. Never confirm on the person's " +
      'behalf. Reps change only their own open deals; changing a won or lost deal needs a manager, and reopening ' +
      'one needs a new expected_close_date.',
    input: Input,
    output: Output,
    run: (args, call) => updateDeal(args, call),
  });
}

async function updateDeal(args: Input, call: ToolCall): Promise<ToolReply<Output>> {
  const { deps, principal, ctx } = call;
  const write = writeCallFor(call, args.idempotency_key);

  // A retry of a change that was already applied returns the first result, whatever round it arrives in.
  const prior = await priorResult<Applied>(deps.db, write);
  if (prior) return applied(prior.result, true);

  const change = changeFrom(args);
  const binding = { userId: principal.userId, subject: principal.subject, clientId: principal.clientId, tool: TOOL };

  // Second step of the token flow.
  if (args.confirmation_token) {
    if (deps.confirmationMode !== 'token_fallback') {
      throw forbidden('Confirmation tokens are turned off on this server; the person must confirm in their app.');
    }
    const claims = deps.confirmations.verify(args.confirmation_token, { ...binding, args: call.args });
    call.correlationId = claims.jti;
    await deps.confirmations.assertUnused(deps.db, claims);
    const record = await getDealRecord(deps.db, args.deal_id);
    assertVersion(record, claims.ver);
    const plan = planDealUpdate(record, change, principal);
    return apply(call, write, plan, (client) => deps.confirmations.consume(client, claims));
  }

  // Second round of the elicitation flow.
  const state = ctx.mcpReq.requestState<ConfirmState>();
  if (state) {
    const matches =
      state.tool === TOOL &&
      state.userId === principal.userId &&
      state.subject === principal.subject &&
      state.clientId === principal.clientId &&
      state.argsHash === argumentsHash(call.args);
    if (!matches)
      throw new AppError('confirmation_invalid', 'The confirmation does not match this change. Start again.');
    if (Date.now() - state.issuedAt > CONFIRM_WINDOW_MS) {
      throw new AppError('confirmation_invalid', 'The confirmation expired. Call update_deal again for a new preview.');
    }
    call.correlationId = state.correlationId;
    const accepted = acceptedContent(ctx.mcpReq.inputResponses, 'confirm', ConfirmAnswer);
    const answer = inputResponse(ctx.mcpReq.inputResponses, 'confirm');
    const record = await getDealRecord(deps.db, args.deal_id);
    assertVersion(record, state.version);
    const plan = planDealUpdate(record, change, principal);
    if (accepted?.confirm === true) return apply(call, write, plan);
    if (answer.kind === 'elicit') {
      return {
        type: 'ok',
        text: 'The person did not confirm, so nothing was changed.',
        data: {
          status: 'cancelled',
          summary: plan.summary,
          changes: plan.changes,
          deal: null,
          confirmation_token: null,
          expires_at: null,
        },
        outcome: 'cancelled',
      };
    }
    // No answer arrived (the client dropped it): ask again below, with a fresh state.
  }

  // First call: work out the change, then ask.
  const plan = planDealUpdate(await getDealRecord(deps.db, args.deal_id), change, principal);

  if (clientCanElicit(ctx, call.connectedCapabilities())) {
    call.correlationId = state?.correlationId ?? randomUUID();
    const requestState = await deps.requestState.mint(
      {
        ...binding,
        argsHash: argumentsHash(call.args),
        version: plan.version,
        issuedAt: Date.now(),
        correlationId: call.correlationId,
      },
      ctx,
    );
    return {
      type: 'input_required',
      result: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${plan.summary} Apply this change?`,
            requestedSchema: ConfirmAnswer,
          }),
        },
        requestState,
      }),
    };
  }

  if (deps.confirmationMode !== 'token_fallback') {
    throw forbidden(
      'This server applies deal changes only after the person confirms in their app, and this app cannot ask. ' +
        'Make the change in the CRM directly.',
    );
  }

  const { token, id, expiresAt } = deps.confirmations.issue({ ...binding, args: call.args, version: plan.version });
  // The preview and the confirmed change share the token's id in the audit log.
  call.correlationId = id;
  return {
    type: 'ok',
    text:
      `Not changed yet. ${plan.summary} Show this to the person. If they agree, call update_deal again with the same ` +
      `arguments and confirmation_token. The token works once and expires in ${CONFIRMATION_TTL_SECONDS / 60} minutes.`,
    data: {
      status: 'confirmation_required',
      summary: plan.summary,
      changes: plan.changes,
      deal: null,
      confirmation_token: token,
      expires_at: expiresAt.toISOString(),
    },
    outcome: 'confirmation_requested',
  };
}

async function apply(
  call: ToolCall,
  write: WriteCall,
  plan: DealPlan,
  beforeWrite?: (client: Queryable) => Promise<void>,
): Promise<ToolReply<Output>> {
  const { result, replayed } = await runWrite<Applied>(call.deps.db, write, async (client) => {
    await beforeWrite?.(client);
    const deal = await applyDealUpdate(client, call.principal, plan);
    return { summary: plan.summary, changes: plan.changes, deal };
  });
  return applied(result, replayed);
}

function applied(result: Applied, replayed: boolean): ToolReply<Output> {
  return {
    type: 'ok',
    text: `${replayed ? 'Already applied' : 'Done'}: ${result.summary}`,
    data: {
      status: 'updated',
      summary: result.summary,
      changes: result.changes,
      deal: result.deal,
      confirmation_token: null,
      expires_at: null,
    },
    outcome: replayed ? 'replayed' : 'ok',
  };
}
