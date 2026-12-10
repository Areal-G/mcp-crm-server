import { randomUUID } from 'node:crypto';
import {
  ProtocolError,
  ProtocolErrorCode,
  requireScopes,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type McpServer,
  type RegisteredTool,
  type ServerContext,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';
import type * as z from 'zod';
import { requireScope, SCOPES, type Principal, type Scope } from '../auth/principal.js';
import type { WriteCall } from '../crm/changes/write.js';
import type { Queryable } from '../db/pool.js';
import { requestContext } from '../logger.js';
import { writeAudit, type AuditOutcome } from '../platform/audit.js';
import { AppError, type ErrorCode } from '../platform/errors.js';
import { requestHash } from '../platform/idempotency.js';
import { hitRateLimit, type RateBucket } from '../platform/rate-limit.js';
import type { ServerDeps } from './deps.js';

/**
 * Every tool, resource and prompt goes through this file, so the cross-cutting rules live in one place and none
 * can forget them: rate limit by caller (before any lookup), who is calling, does the token carry the scope, and an
 * audit row for every outcome (success, refusal, error, confirmation asked, cancelled, replayed).
 */

export type ToolKind = 'read' | 'write';

/** What a write in crm/changes needs from the call: who, which tool, the in-transaction audit hook, the key. */
export function writeCallFor(call: ToolCall, idempotencyKey: string | undefined): WriteCall {
  return {
    principal: call.principal,
    tool: call.tool,
    auditOk: call.auditOk,
    idempotency: idempotencyKey ? { key: idempotencyKey, hash: requestHash(call.tool, call.args) } : undefined,
  };
}

export interface ToolCall {
  principal: Principal;
  requestId: string;
  tool: string;
  /** Validated arguments, as recorded (redacted) in the audit log. */
  args: Record<string, unknown>;
  ctx: ServerContext;
  deps: ServerDeps;
  /** What a 2025-era client declared when it connected (2026 clients declare per request, in ctx). */
  connectedCapabilities: () => ClientCapabilities | undefined;
  /** Links the audit rows of one confirmed change; set by tools that ask for confirmation. */
  correlationId?: string | undefined;
  /** Writes this call's 'ok' audit row; pass to a write so the row commits (or rolls back) with the change. */
  auditOk: (client: Queryable) => Promise<void>;
}

export type ToolReply<O> =
  | {
      type: 'ok';
      /** One or two sentences for the person reading the chat; the data follows as JSON. */
      text: string;
      data: O;
      outcome?: Extract<AuditOutcome, 'ok' | 'replayed' | 'cancelled' | 'confirmation_requested'>;
    }
  | { type: 'input_required'; result: InputRequiredResult };

export interface ToolSpec<I extends z.ZodObject, O extends z.ZodObject> {
  name: string;
  title: string;
  description: string;
  kind: ToolKind;
  /** Defaults to crm:read for reads and crm:write for writes. */
  scope?: Scope;
  input: I;
  output: O;
  annotations?: Omit<ToolAnnotations, 'title' | 'readOnlyHint'>;
  run: (args: z.infer<I>, call: ToolCall) => Promise<ToolReply<z.infer<O>>>;
}

const scopeFor = (spec: { kind: ToolKind; scope?: Scope | undefined }): Scope =>
  spec.scope ?? (spec.kind === 'read' ? SCOPES.read : SCOPES.write);

export function registerCrmTool<I extends z.ZodObject, O extends z.ZodObject>(
  server: McpServer,
  deps: ServerDeps,
  spec: ToolSpec<I, O>,
): void {
  // The SDK types a callback's result against its outputSchema. With a generic schema TypeScript cannot follow
  // that, so the call goes through this one non-generic view. Nothing is lost: ToolSpec types each handler against
  // its own schemas, and the SDK validates every result against outputSchema at runtime.
  type RegisterView = (
    name: string,
    config: {
      title: string;
      description: string;
      inputSchema: z.ZodObject;
      outputSchema: z.ZodObject;
      annotations: ToolAnnotations;
      scopeChallenge?: ReturnType<typeof requireScopes>;
    },
    callback: (args: Record<string, unknown>, ctx: ServerContext) => Promise<CallToolResult | InputRequiredResult>,
  ) => RegisteredTool;
  // typescript-eslint resolves `.bind` on the overloaded method to its deprecated raw-shape overload and then
  // misreads this cast; the view below is the current z.object() overload.
  // eslint-disable-next-line @typescript-eslint/no-deprecated, @typescript-eslint/no-unnecessary-type-assertion
  const register = server.registerTool.bind(server) as unknown as RegisterView;

  const scope = scopeFor(spec);
  register(
    spec.name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.input,
      outputSchema: spec.output,
      annotations: { title: spec.title, readOnlyHint: spec.kind === 'read', openWorldHint: false, ...spec.annotations },
      // Over HTTP, a token without the scope gets a 403 insufficient_scope challenge before the tool runs, so the
      // client can ask the person to grant it (step-up). crm:read is already required for every request.
      ...(scope === SCOPES.read ? {} : { scopeChallenge: requireScopes(scope) }),
    },
    (args, ctx) =>
      inRequestContext(() =>
        runTool(spec, deps, args as z.output<I>, ctx, () => {
          // The 2025-era handshake is the only place these are known for legacy clients.
          // eslint-disable-next-line @typescript-eslint/no-deprecated
          return server.server.getClientCapabilities();
        }),
      ),
  );
}

/** Runs `work` with a request id in the log context (HTTP already set one per request; stdio gets one per call). */
function inRequestContext<T>(work: () => Promise<T>): Promise<T> {
  return requestContext.getStore() ? work() : requestContext.run({ requestId: randomUUID() }, work);
}

function currentRequestId(): string {
  return requestContext.getStore()?.requestId ?? randomUUID();
}

interface Tracked {
  principal?: Principal | undefined;
  correlationId?: string | undefined;
}

/** Audit helper shared by tools, resources and prompts. */
function auditor(deps: ServerDeps, ctx: ServerContext, operation: string, args: Record<string, unknown>) {
  const started = performance.now();
  const requestId = currentRequestId();
  const hint = deps.callerHint(ctx);
  const write = (db: Queryable, tracked: Tracked, outcome: AuditOutcome, error?: string): Promise<void> =>
    writeAudit(db, {
      requestId,
      userId: tracked.principal?.userId ?? null,
      actor: tracked.principal?.email ?? hint.actor,
      idpSubject: tracked.principal?.subject ?? hint.subject,
      clientId: tracked.principal?.clientId ?? hint.clientId,
      operation,
      arguments: args,
      outcome,
      error,
      correlationId: tracked.correlationId,
      durationMs: performance.now() - started,
    });
  return {
    requestId,
    hint,
    started,
    write,
    /** Outside a transaction: a failed audit insert is logged loudly but does not hide the answer. */
    async outside(tracked: Tracked, outcome: AuditOutcome, error?: string): Promise<void> {
      try {
        await write(deps.db, tracked, outcome, error);
      } catch (auditError) {
        deps.logger.error({ err: auditError, operation }, 'audit write failed');
      }
    },
  };
}

async function limit(deps: ServerDeps, hint: { subject: string | null; actor: string }, bucket: RateBucket) {
  const key = hint.subject ? `sub:${hint.subject}` : `actor:${hint.actor}`;
  const perMinute = bucket === 'read' ? deps.limits.readsPerMinute : deps.limits.writesPerMinute;
  await hitRateLimit(deps.db, key, bucket, perMinute);
}

function outcomeOf(code: ErrorCode): AuditOutcome {
  if (code === 'forbidden' || code === 'no_crm_account') return 'denied';
  if (code === 'rate_limited') return 'rate_limited';
  return 'error';
}

async function runTool<I extends z.ZodObject, O extends z.ZodObject>(
  spec: ToolSpec<I, O>,
  deps: ServerDeps,
  args: z.infer<I>,
  ctx: ServerContext,
  connectedCapabilities: () => ClientCapabilities | undefined,
): Promise<CallToolResult | InputRequiredResult> {
  const recorded = args as Record<string, unknown>;
  const audit = auditor(deps, ctx, spec.name, recorded);
  const tracked: Tracked = {};
  // An object, not a let: TypeScript cannot see the assignment inside the auditOk callback.
  const audited = { inTransaction: false };

  try {
    await limit(deps, audit.hint, spec.kind);
    tracked.principal = await deps.resolvePrincipal(ctx);
    requireScope(tracked.principal, scopeFor(spec));

    const call: ToolCall = {
      principal: tracked.principal,
      requestId: audit.requestId,
      tool: spec.name,
      args: recorded,
      ctx,
      deps,
      connectedCapabilities,
      auditOk: async (client) => {
        tracked.correlationId = call.correlationId;
        await audit.write(client, tracked, 'ok');
        audited.inTransaction = true;
      },
    };
    const reply = await spec.run(args, call);
    tracked.correlationId = call.correlationId;

    if (reply.type === 'input_required') {
      await audit.outside(tracked, 'confirmation_requested');
      return reply.result;
    }
    const outcome = reply.outcome ?? 'ok';
    if (!(audited.inTransaction && outcome === 'ok')) await audit.outside(tracked, outcome);
    deps.logger.info(
      { tool: spec.name, userId: tracked.principal.userId, outcome, ms: elapsed(audit.started) },
      'tool call',
    );
    return {
      content: [{ type: 'text', text: `${reply.text}\n\n${JSON.stringify(reply.data)}` }],
      structuredContent: reply.data,
    };
  } catch (error) {
    if (error instanceof AppError) {
      await audit.outside(tracked, outcomeOf(error.code), `${error.code}: ${error.message}`);
      deps.logger.info(
        { tool: spec.name, userId: tracked.principal?.userId, code: error.code, ms: elapsed(audit.started) },
        'tool call refused',
      );
      return errorResult(error.code, error.message, error.details);
    }
    await audit.outside(tracked, 'error', 'internal error');
    deps.logger.error({ err: error, tool: spec.name, userId: tracked.principal?.userId }, 'tool call failed');
    return errorResult(
      'internal',
      `Something went wrong on the server (request ${audit.requestId}). Nothing was changed.`,
      {
        request_id: audit.requestId,
      },
    );
  }
}

/**
 * Tool errors go back as a result with isError, so the model can read them and correct itself. The text starts
 * with the code and ends with a JSON line for clients that parse it. There is no structuredContent: that would
 * have to match the tool's outputSchema, which describes success.
 */
function errorResult(code: string, message: string, details: Record<string, unknown>): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: `[${code}] ${message}\n${JSON.stringify({ error: { code, ...details } })}` }],
  };
}

/**
 * The same rules for resource reads and prompts: rate limit, sign-in, audit. Refusals become protocol errors,
 * which is how resources and prompts report failure.
 */
export async function guarded<T>(
  deps: ServerDeps,
  ctx: ServerContext,
  operation: string,
  args: Record<string, unknown>,
  work: (principal: Principal) => Promise<T>,
): Promise<T> {
  return inRequestContext(async () => {
    const audit = auditor(deps, ctx, operation, args);
    const tracked: Tracked = {};
    try {
      await limit(deps, audit.hint, 'read');
      tracked.principal = await deps.resolvePrincipal(ctx);
      requireScope(tracked.principal, SCOPES.read);
      const result = await work(tracked.principal);
      await audit.outside(tracked, 'ok');
      return result;
    } catch (error) {
      if (error instanceof AppError) {
        await audit.outside(tracked, outcomeOf(error.code), `${error.code}: ${error.message}`);
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `[${error.code}] ${error.message}`);
      }
      await audit.outside(tracked, 'error', 'internal error');
      deps.logger.error({ err: error, operation }, 'request failed');
      throw new ProtocolError(ProtocolErrorCode.InternalError, `Server error (request ${audit.requestId}).`);
    }
  });
}

const elapsed = (started: number): number => Math.round(performance.now() - started);
