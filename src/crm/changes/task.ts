import { storedText } from '../../platform/text.js';
import { requireWriter, type Principal } from '../../auth/principal.js';
import { onlyRow, type Queryable } from '../../db/pool.js';
import { forbidden, invalidInput, notFound } from '../../platform/errors.js';
import { addDays, todayUtc } from '../format.js';
import type { Person, Ref } from '../models.js';
import { resolveTarget } from './write.js';

export interface TaskInput {
  deal_id?: number | undefined;
  company_id?: number | undefined;
  subject: string;
  due_date: string;
  assignee_email?: string | undefined;
}

export interface CreatedTask {
  task: { id: number; subject: string; due_date: string; assignee: Person; company: Ref; deal_id: number | null };
}

export async function createTask(
  client: Queryable,
  principal: Principal,
  input: TaskInput,
  today = todayUtc(),
): Promise<CreatedTask> {
  const subject = storedText(input.subject, 'subject');
  const target = await resolveTarget(client, principal, { dealId: input.deal_id, companyId: input.company_id });
  if (input.due_date < today) throw invalidInput(`due_date is in the past (today is ${today}).`);
  if (input.due_date > addDays(today, 366))
    throw invalidInput(`due_date is more than a year away (today is ${today}).`);

  let assignee: Person = { id: principal.userId, email: principal.email, name: principal.name };
  const requested = input.assignee_email?.trim().toLowerCase();
  if (requested && requested !== principal.email) {
    if (principal.role !== 'manager') throw forbidden('Reps can create tasks only for themselves.');
    const { rows } = await client.query<Person>(
      'SELECT id, email, full_name AS name FROM users WHERE email = $1 AND active',
      [requested],
    );
    const found = rows[0];
    if (!found) throw invalidInput(`No active CRM user has the email ${requested}. See list_team_members.`);
    assignee = found;
  }
  const inserted = await client.query<{ id: number }>(
    `INSERT INTO tasks (company_id, deal_id, assignee_id, created_by, subject, due_date)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [target.companyId, target.dealId, assignee.id, principal.userId, subject, input.due_date],
  );
  return {
    task: {
      id: onlyRow(inserted).id,
      subject,
      due_date: input.due_date,
      assignee,
      company: { id: target.companyId, name: target.companyName },
      deal_id: target.dealId,
    },
  };
}

export interface CompletedTask {
  task: { id: number; subject: string; completed_at: string };
  already_done: boolean;
}

/** Idempotent: completing a task that is already done changes nothing and says so. */
export async function completeTask(client: Queryable, principal: Principal, taskId: number): Promise<CompletedTask> {
  requireWriter(principal);
  const { rows } = await client.query<{ id: number; subject: string; assignee_id: number; completed_at: Date | null }>(
    'SELECT id, subject, assignee_id, completed_at FROM tasks WHERE id = $1 FOR UPDATE',
    [taskId],
  );
  const task = rows[0];
  if (!task) throw notFound('Task', taskId);
  if (principal.role !== 'manager' && task.assignee_id !== principal.userId) {
    throw forbidden('Only the assignee or a sales manager can complete this task.');
  }
  if (task.completed_at) {
    return {
      task: { id: task.id, subject: task.subject, completed_at: task.completed_at.toISOString() },
      already_done: true,
    };
  }
  const updated = await client.query<{ completed_at: Date }>(
    'UPDATE tasks SET completed_at = now() WHERE id = $1 RETURNING completed_at',
    [taskId],
  );
  return {
    task: { id: task.id, subject: task.subject, completed_at: onlyRow(updated).completed_at.toISOString() },
    already_done: false,
  };
}
