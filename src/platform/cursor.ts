import * as z from 'zod';
import { invalidInput } from './errors.js';
import { base64url } from './signing.js';

/**
 * Keyset pagination: the cursor holds the last row's sort key and id. It is base64url JSON, not signed: a
 * tampered cursor can only move the starting point, because every query still applies the caller's filters.
 * It is still validated for the query it is used with, so a cursor from another list is a clear input error and
 * never reaches Postgres as a bad cast.
 */
export type CursorKind = 'text' | 'date' | 'timestamp';

const KEY: Record<CursorKind, z.ZodType<string>> = {
  text: z.string().max(300),
  date: z.iso.date(),
  timestamp: z.iso.datetime(),
};

export interface Cursor {
  k: string;
  id: number;
}

export function encodeCursor(cursor: Cursor): string {
  return base64url.encode(JSON.stringify(cursor));
}

export function decodeCursor(text: string | undefined, kind: CursorKind): Cursor | undefined {
  if (text === undefined) return undefined;
  const shape = z.object({ k: KEY[kind], id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
  try {
    return shape.parse(JSON.parse(base64url.decode(text).toString('utf8')));
  } catch {
    throw invalidInput('The cursor is not valid for this list. Start again without a cursor.');
  }
}

/** Builds the next cursor when the query returned one row more than the page size. */
export function page<T extends { id: number }>(
  rows: T[],
  limit: number,
  sortKey: (row: T) => string,
): { items: T[]; next_cursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    next_cursor: rows.length > limit && last ? encodeCursor({ k: sortKey(last), id: last.id }) : null,
  };
}
