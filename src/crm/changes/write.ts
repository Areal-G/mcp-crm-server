import { requireWriter, type Principal } from '../../auth/principal.js';
import { inTransaction, type Db, type Queryable } from '../../db/pool.js';
import { forbidden, invalidInput, notFound, PG, pgCode, pgConstraint } from '../../platform/errors.js';
import { findIdempotent, IdempotencyRace, storeIdempotent } from '../../platform/idempotency.js';
import { getDealRecord } from '../deals.js';

/**
 * Every write runs in one transaction together with its audit row and its idempotency key, so the log never
 * claims a change that rolled back and a retried request never writes twice.
 */

export interface WriteCall {
  principal: Principal;
  tool: string;
  /** Writes the call's 'ok' audit row; runs inside the write's transaction. */
  auditOk: (client: Queryable) => Promise<void>;
  idempotency?: { key: string; hash: string } | undefined;
}

export interface WriteResult<T> {
  result: T;
  replayed: boolean;
}

/** The stored result for this idempotency key, if the same request was already applied. */
export async function priorResult<T>(db: Db, call: WriteCall): Promise<WriteResult<T> | undefined> {
  if (!call.idempotency) return undefined;
  const prior = await findIdempotent(db, call.principal.userId, call.idempotency.key, call.idempotency.hash);
  // The stored JSON is what this same tool returned for this key, so it has the tool's result type.
  return prior ? { result: prior.response as T, replayed: true } : undefined;
}

export async function runWrite<T>(
  db: Db,
  call: WriteCall,
  work: (client: Queryable) => Promise<T>,
): Promise<WriteResult<T>> {
  const prior = await priorResult<T>(db, call);
  if (prior) return prior;
  const { idempotency } = call;
  try {
    const result = await inTransaction(db, async (client) => {
      const value = await work(client);
      if (idempotency) {
        await storeIdempotent(client, {
          userId: call.principal.userId,
          key: idempotency.key,
          tool: call.tool,
          hash: idempotency.hash,
          response: value,
        });
      }
      await call.auditOk(client);
      return value;
    });
    return { result, replayed: false };
  } catch (error) {
    if (error instanceof IdempotencyRace) {
      const winner = await priorResult<T>(db, call);
      if (winner) return winner;
    }
    throw translateConstraint(error);
  }
}

/** Constraint names from db/migrations, mapped to messages a person understands. */
const CONSTRAINT_MESSAGES: Record<string, string> = {
  activity_contact_at_company: 'That contact does not work at this company.',
  activity_deal_at_company: 'That deal does not belong to this company.',
  task_deal_at_company: 'That deal does not belong to this company.',
  deal_contact_at_company: 'That contact does not work at this company.',
  lost_needs_reason: 'A lost deal needs a lost_reason, and only lost deals have one.',
  closed_iff_won_or_lost: 'Only won and lost deals have a close time.',
};

/** The schema enforces the important rules; turn its refusals into messages a person understands. */
function translateConstraint(error: unknown): unknown {
  const code = pgCode(error);
  if (code !== PG.foreignKeyViolation && code !== PG.checkViolation) return error;
  const constraint = pgConstraint(error) ?? '';
  return invalidInput(CONSTRAINT_MESSAGES[constraint] ?? 'The change breaks a CRM rule.', { constraint });
}

export interface Target {
  companyId: number;
  companyName: string;
  dealId: number | null;
  /** Owner of the deal when there is one, otherwise of the company. */
  ownerId: number;
}

/** Resolves "this deal" or "this company" and checks the caller may add to it. */
export async function resolveTarget(
  client: Queryable,
  principal: Principal,
  ref: { dealId?: number | undefined; companyId?: number | undefined },
): Promise<Target> {
  requireWriter(principal);
  let target: Target;
  if (ref.dealId !== undefined) {
    const record = await getDealRecord(client, ref.dealId);
    if (ref.companyId !== undefined && ref.companyId !== record.companyId) {
      throw invalidInput(
        `Deal ${record.deal.id} belongs to company ${record.companyId}, not company ${ref.companyId}.`,
      );
    }
    target = {
      companyId: record.companyId,
      companyName: record.deal.company.name,
      dealId: record.deal.id,
      ownerId: record.ownerId,
    };
  } else if (ref.companyId !== undefined) {
    const { rows } = await client.query<{ id: number; name: string; owner_id: number }>(
      'SELECT id, name, owner_id FROM companies WHERE id = $1',
      [ref.companyId],
    );
    const company = rows[0];
    if (!company) throw notFound('Company', ref.companyId);
    target = { companyId: company.id, companyName: company.name, dealId: null, ownerId: company.owner_id };
  } else {
    throw invalidInput('Give a deal_id or a company_id.');
  }
  if (principal.role !== 'manager' && target.ownerId !== principal.userId) {
    throw forbidden(
      `Only the owner of this ${target.dealId === null ? 'account' : 'deal'} or a sales manager can add to it.`,
    );
  }
  return target;
}
