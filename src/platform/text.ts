/**
 * Text written by people (activity notes, task subjects, lost reasons) reaches the model. It is data, never
 * instructions, and it must not be able to disguise itself as something the server said. These helpers keep it
 * short and on one line wherever the server quotes it in its own sentences.
 */

import { invalidInput } from './errors.js';

// C0/C1 control characters, zero-width and bidi-override characters.
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** Removes invisible characters; keeps line breaks and tabs. */
export function cleanText(text: string): string {
  return text.replace(INVISIBLE, '');
}

/**
 * Text a person asked to store: invisible characters removed and outer space trimmed. Refuses text that is
 * empty once cleaned, so a subject made only of invisible characters cannot look blank in the CRM.
 */
export function storedText(text: string, field: string): string {
  const clean = cleanText(text).trim();
  if (!clean) throw invalidInput(`${field} is empty once invisible characters are removed.`);
  return clean;
}

/** Like storedText for optional fields: empty becomes null. */
export function optionalText(text: string | undefined): string | null {
  const clean = text === undefined ? '' : cleanText(text).trim();
  return clean || null;
}

/** One line, quoted and cut to `max` characters, for use inside a sentence the server writes. */
export function quote(text: string, max = 80): string {
  const line = cleanText(text).replace(/\s+/g, ' ').trim();
  return `"${line.length > max ? `${line.slice(0, max - 1)}…` : line}"`;
}

/** Cuts long free text for list views; the caller reports that it was cut. */
export function truncate(text: string, max: number): { text: string; truncated: boolean } {
  const clean = cleanText(text);
  return clean.length > max
    ? { text: `${clean.slice(0, max - 1)}…`, truncated: true }
    : { text: clean, truncated: false };
}
