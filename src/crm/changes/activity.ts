import type { Principal } from '../../auth/principal.js';
import { onlyRow, type Queryable } from '../../db/pool.js';
import { invalidInput, notFound } from '../../platform/errors.js';
import { optionalText, storedText } from '../../platform/text.js';
import { contactCompany } from '../contacts.js';
import { isoDay } from '../format.js';
import type { ActivityKind, Ref } from '../models.js';
import { resolveTarget } from './write.js';

export interface ActivityInput {
  deal_id?: number | undefined;
  company_id?: number | undefined;
  contact_id?: number | undefined;
  kind: ActivityKind;
  subject: string;
  body?: string | undefined;
  occurred_at?: string | undefined;
}

export interface LoggedActivity {
  activity: {
    id: number;
    kind: ActivityKind;
    subject: string;
    occurred_at: string;
    company: Ref;
    deal_id: number | null;
  };
}

const MAX_BACKDATE_DAYS = 90;
const CLOCK_SKEW_MS = 5 * 60_000;

/** Records something that already happened. Moves the deal's last-activity time forward, never back. */
export async function logActivity(
  client: Queryable,
  principal: Principal,
  input: ActivityInput,
  now = new Date(),
): Promise<LoggedActivity> {
  const subject = storedText(input.subject, 'subject');
  const body = optionalText(input.body);
  const target = await resolveTarget(client, principal, { dealId: input.deal_id, companyId: input.company_id });
  if (input.contact_id !== undefined) {
    const company = await contactCompany(client, input.contact_id);
    if (!company) throw notFound('Contact', input.contact_id);
    if (company.id !== target.companyId) {
      throw invalidInput(`Contact ${input.contact_id} works at ${company.name}, not ${target.companyName}.`);
    }
  }
  const occurredAt = input.occurred_at ? new Date(input.occurred_at) : now;
  if (occurredAt.getTime() > now.getTime() + CLOCK_SKEW_MS) {
    throw invalidInput(
      `occurred_at is in the future (it is now ${now.toISOString()}). Log activities after they happen; use ` +
        'create_task for plans.',
    );
  }
  if (occurredAt.getTime() < now.getTime() - MAX_BACKDATE_DAYS * 86_400_000) {
    throw invalidInput(`occurred_at is more than ${MAX_BACKDATE_DAYS} days ago (today is ${isoDay(now)}).`);
  }
  const inserted = await client.query<{ id: number }>(
    `INSERT INTO activities (company_id, deal_id, contact_id, author_id, kind, subject, body, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      target.companyId,
      target.dealId,
      input.contact_id ?? null,
      principal.userId,
      input.kind,
      subject,
      body,
      occurredAt,
    ],
  );
  if (target.dealId !== null) {
    await client.query(
      `UPDATE deals SET last_activity_at = greatest(last_activity_at, $2), updated_at = now() WHERE id = $1`,
      [target.dealId, occurredAt],
    );
  }
  return {
    activity: {
      id: onlyRow(inserted).id,
      kind: input.kind,
      subject,
      occurred_at: occurredAt.toISOString(),
      company: { id: target.companyId, name: target.companyName },
      deal_id: target.dealId,
    },
  };
}
