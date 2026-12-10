/**
 * Errors a tool can return to the model. Each has a stable `code` the model (or a client) can branch on and a
 * message written for the person reading the chat, ending with what to do next. Anything that is not an AppError
 * is a bug: the runner logs it and the model only sees "internal error" with the request id.
 */
export type ErrorCode =
  | 'not_found'
  | 'forbidden'
  | 'invalid_input'
  | 'conflict'
  | 'rate_limited'
  | 'confirmation_invalid'
  | 'idempotency_mismatch'
  | 'no_crm_account';

export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/** Where the model can look up the right id when it guessed a wrong one. */
const FIND_HINTS: Record<string, string> = {
  Company: 'Find company ids with search_companies.',
  Deal: 'Find deal ids with list_deals or get_company.',
  Contact: 'Find contact ids with search_contacts or get_company.',
  Task: 'Find task ids with list_tasks.',
};

export const notFound = (what: string, id: number | string): AppError =>
  new AppError('not_found', `${what} ${id} does not exist. ${FIND_HINTS[what] ?? ''}`.trim(), { what, id });

export const forbidden = (message: string): AppError => new AppError('forbidden', message);

export const invalidInput = (message: string, details: Record<string, unknown> = {}): AppError =>
  new AppError('invalid_input', message, details);

/** Postgres error codes this service maps to user-facing errors. */
export const PG = {
  uniqueViolation: '23505',
  foreignKeyViolation: '23503',
  checkViolation: '23514',
  exclusionViolation: '23P01',
} as const;

export function pgCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

export function pgConstraint(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'constraint' in error && typeof error.constraint === 'string'
    ? error.constraint
    : undefined;
}
