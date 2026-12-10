import * as z from 'zod';
import { STAGES } from '../crm/models.js';

/**
 * Input pieces shared by several tools: strict about what the model may send. Output shapes live with the data
 * in crm/models.ts.
 */

export const Id = z.number().int().positive().max(2_147_483_647);

/** A calendar date from 2000 on, so a typo like 0226-05-01 is an input error rather than a strange query. */
export const IsoDate = z.iso
  .date()
  .refine((value) => value >= '2000-01-01', 'Dates before 2000 are not valid here')
  .describe('A calendar date, YYYY-MM-DD');

export const Limit = z.number().int().min(1).max(50).default(20).describe('How many results to return (1-50)');
export const CursorArg = z.string().max(500).optional().describe('next_cursor from the previous page of the same list');
export const NextCursor = z.string().nullable().describe('Pass as cursor to get the next page; null on the last page');
export const StageEnum = z.enum(STAGES).describe('Pipeline stage: lead, qualified, proposal, negotiation, won or lost');
export const AmountUsd = z.number().min(0).max(1_000_000_000).describe('US dollars, at most two decimal places');

export const PersonArg = z
  .string()
  .trim()
  .max(254)
  .optional()
  .describe('"me" for the signed-in person, "all" for everyone, or a teammate\'s email (see list_team_members)');

export const IdempotencyKey = z
  .string()
  .min(8)
  .max(100)
  .regex(/^[A-Za-z0-9_.:-]+$/)
  .optional()
  .describe('Optional. Send the same key when retrying the same change so it is applied only once.');

export const plural = (count: number, word: string, many = `${word}s`): string =>
  `${count} ${count === 1 ? word : many}`;
