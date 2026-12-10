import { requireOwnerOrManager, requireWriter, type Principal } from '../../auth/principal.js';
import { onlyRow, type Queryable } from '../../db/pool.js';
import { AppError, forbidden, invalidInput, notFound } from '../../platform/errors.js';
import { optionalText, quote, storedText } from '../../platform/text.js';
import { contactCompany } from '../contacts.js';
import { getDealRecord, type DealRecord } from '../deals.js';
import { addDays, formatUsd, todayUtc } from '../format.js';
import { CLOSED_STAGES_SQL, isClosed, type Deal, type Person, type Stage } from '../models.js';

/**
 * Deal changes. update_deal works in two halves so the person can confirm in between: `planDealUpdate` works out
 * exactly what would change and writes nothing; `applyDealUpdate` applies that plan later, but only if the deal
 * is still at the version that was previewed.
 */

export interface DealChangeInput {
  stage?: Stage | undefined;
  amountCents?: number | undefined;
  expectedCloseDate?: string | undefined;
  lostReason?: string | undefined;
}

export interface FieldChange {
  field: 'stage' | 'amount' | 'expected_close_date' | 'lost_reason';
  from: string | null;
  to: string | null;
}

export interface DealPlan {
  dealId: number;
  version: number;
  next: { stage: Stage; amountCents: number; expectedCloseDate: string; lostReason: string | null };
  changes: FieldChange[];
  summary: string;
}

const MAX_CLOSE_YEARS = 3;
const label = (stage: Stage): string => stage.charAt(0).toUpperCase() + stage.slice(1);

/** Refuses when the deal moved on since the version the person previewed. */
export function assertVersion(record: DealRecord, previewed: number | undefined): void {
  if (previewed !== undefined && record.deal.version !== previewed) {
    throw new AppError(
      'conflict',
      'The deal changed after the preview. Look at it again and confirm the new preview.',
      {
        previewed_version: previewed,
        current_version: record.deal.version,
      },
    );
  }
}

/**
 * Works out exactly what would change, enforcing permissions and pipeline rules. Writes nothing.
 *
 * Rules: reps change only their own open deals. A won or lost deal is history the forecast and commissions rest
 * on, so any change to it (reopening, or editing its amount or reason) needs a manager. Reopening also needs a new
 * expected close date that is not in the past, because the old one no longer means anything.
 */
export function planDealUpdate(
  record: DealRecord,
  input: DealChangeInput,
  principal: Principal,
  today = todayUtc(),
): DealPlan {
  const { deal } = record;
  requireOwnerOrManager(principal, record.ownerId, 'deal');
  if (isClosed(deal.stage) && principal.role !== 'manager') {
    throw forbidden(`This deal is already ${deal.stage}. Only a sales manager can change a closed deal.`);
  }
  const stage = input.stage ?? deal.stage;
  const reopening = isClosed(deal.stage) && !isClosed(stage);
  if (reopening && input.expectedCloseDate === undefined) {
    throw invalidInput(`Reopening a ${deal.stage} deal needs a new expected_close_date (today is ${today}).`);
  }

  let lostReason: string | null;
  if (stage === 'lost') {
    lostReason = optionalText(input.lostReason) ?? record.lostReason;
    if (!lostReason) throw invalidInput('Give a lost_reason when marking a deal lost.');
  } else {
    if (input.lostReason !== undefined) throw invalidInput('lost_reason only applies when the stage is lost.');
    lostReason = null;
  }

  const expectedClose = input.expectedCloseDate ?? deal.expected_close_date;
  if (input.expectedCloseDate !== undefined) {
    if (!isClosed(stage) && expectedClose < today) {
      throw invalidInput(`expected_close_date is in the past (today is ${today}). Pick today or a later date.`);
    }
    if (expectedClose > addDays(today, MAX_CLOSE_YEARS * 366)) {
      throw invalidInput(`expected_close_date is more than ${MAX_CLOSE_YEARS} years away (today is ${today}).`);
    }
  }

  const amountCents = input.amountCents ?? record.amountCents;
  const changes: FieldChange[] = [];
  if (stage !== deal.stage) changes.push({ field: 'stage', from: deal.stage, to: stage });
  if (amountCents !== record.amountCents) {
    changes.push({ field: 'amount', from: formatUsd(record.amountCents), to: formatUsd(amountCents) });
  }
  if (expectedClose !== deal.expected_close_date) {
    changes.push({ field: 'expected_close_date', from: deal.expected_close_date, to: expectedClose });
  }
  if (lostReason !== record.lostReason) changes.push({ field: 'lost_reason', from: record.lostReason, to: lostReason });
  if (changes.length === 0) throw invalidInput('Nothing would change: the deal already has these values.');

  const parts = changes.map((change) => {
    if (change.field === 'stage') return `stage ${label(change.from as Stage)} → ${label(change.to as Stage)}`;
    const show = (value: string | null): string =>
      value === null ? '(none)' : change.field === 'lost_reason' ? quote(value) : value;
    return `${change.field.replace(/_/g, ' ')} ${show(change.from)} → ${show(change.to)}`;
  });
  return {
    dealId: deal.id,
    version: deal.version,
    next: { stage, amountCents, expectedCloseDate: expectedClose, lostReason },
    changes,
    summary: `Update ${quote(deal.name)} at ${quote(deal.company.name, 60)}: ${parts.join('; ')}.`,
  };
}

/**
 * Applies a plan made earlier, possibly in another request. The row is locked and its version checked, so a
 * confirmation never lands on data the person did not see; permissions are checked again because the person's
 * role may have changed since the preview.
 */
export async function applyDealUpdate(client: Queryable, principal: Principal, plan: DealPlan): Promise<Deal> {
  const current = await getDealRecord(client, plan.dealId, true);
  assertVersion(current, plan.version);
  requireOwnerOrManager(principal, current.ownerId, 'deal');
  if (isClosed(current.deal.stage) && principal.role !== 'manager') {
    throw forbidden('Only a sales manager can change a closed deal.');
  }
  const { next } = plan;
  const stageChanged = next.stage !== current.deal.stage;
  await client.query(
    `UPDATE deals
        SET stage = $2::deal_stage, amount_cents = $3, expected_close_date = $4, lost_reason = $5,
            closed_at = CASE WHEN NOT $2::deal_stage = ANY (${CLOSED_STAGES_SQL}) THEN NULL
                             WHEN $6 THEN now()
                             ELSE closed_at END,
            version = version + 1, updated_at = now()
      WHERE id = $1`,
    [plan.dealId, next.stage, next.amountCents, next.expectedCloseDate, next.lostReason, stageChanged],
  );
  if (stageChanged) {
    await client.query(
      'INSERT INTO deal_stage_changes (deal_id, from_stage, to_stage, changed_by) VALUES ($1, $2, $3, $4)',
      [plan.dealId, current.deal.stage, next.stage, principal.userId],
    );
  }
  return (await getDealRecord(client, plan.dealId)).deal;
}

export interface NewDealInput {
  companyId: number;
  name: string;
  amountCents: number;
  expectedCloseDate: string;
  stage: Stage;
  primaryContactId?: number | undefined;
  ownerEmail?: string | undefined;
}

/**
 * Opens a new deal. Reps open deals on accounts they own, for themselves; managers on any account, for anyone
 * active. A deal is born open: won and lost are reached through update_deal, with its confirmation.
 */
export async function createDeal(
  client: Queryable,
  principal: Principal,
  input: NewDealInput,
  today = todayUtc(),
): Promise<Deal> {
  requireWriter(principal);
  if (isClosed(input.stage)) throw invalidInput('New deals start in an open stage; close them with update_deal.');
  const name = storedText(input.name, 'name');
  const { rows } = await client.query<{ id: number; name: string; owner_id: number }>(
    'SELECT id, name, owner_id FROM companies WHERE id = $1',
    [input.companyId],
  );
  const company = rows[0];
  if (!company) throw notFound('Company', input.companyId);
  if (principal.role !== 'manager' && company.owner_id !== principal.userId) {
    throw forbidden('Reps can open deals only on accounts they own. Ask the account owner or a sales manager.');
  }
  if (input.expectedCloseDate < today) {
    throw invalidInput(`expected_close_date is in the past (today is ${today}).`);
  }
  if (input.expectedCloseDate > addDays(today, MAX_CLOSE_YEARS * 366)) {
    throw invalidInput(`expected_close_date is more than ${MAX_CLOSE_YEARS} years away (today is ${today}).`);
  }
  if (input.primaryContactId !== undefined) {
    const at = await contactCompany(client, input.primaryContactId);
    if (!at) throw notFound('Contact', input.primaryContactId);
    if (at.id !== company.id) {
      throw invalidInput(`Contact ${input.primaryContactId} works at ${at.name}, not ${company.name}.`);
    }
  }

  let owner: Person = { id: principal.userId, email: principal.email, name: principal.name };
  const requested = input.ownerEmail?.trim().toLowerCase();
  if (requested && requested !== principal.email) {
    if (principal.role !== 'manager') throw forbidden('Reps can open deals only for themselves.');
    const found = await client.query<Person>(
      'SELECT id, email, full_name AS name FROM users WHERE email = $1 AND active',
      [requested],
    );
    if (!found.rows[0]) throw invalidInput(`No active CRM user has the email ${requested}. See list_team_members.`);
    owner = found.rows[0];
  }

  const inserted = await client.query<{ id: number }>(
    `INSERT INTO deals (company_id, primary_contact_id, owner_id, name, stage, amount_cents, expected_close_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      company.id,
      input.primaryContactId ?? null,
      owner.id,
      name,
      input.stage,
      input.amountCents,
      input.expectedCloseDate,
    ],
  );
  const dealId = onlyRow(inserted).id;
  await client.query(
    'INSERT INTO deal_stage_changes (deal_id, from_stage, to_stage, changed_by) VALUES ($1, NULL, $2, $3)',
    [dealId, input.stage, principal.userId],
  );
  return (await getDealRecord(client, dealId)).deal;
}
