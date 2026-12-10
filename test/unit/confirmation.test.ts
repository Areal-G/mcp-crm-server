import { describe, expect, it } from 'vitest';
import { argumentsHash, Confirmations, type ConfirmationBinding } from '../../src/platform/confirmation.js';
import { AppError } from '../../src/platform/errors.js';

const SECRET = 'unit-test-secret-that-is-at-least-32-chars';
const args = { deal_id: 7, stage: 'won' };
const expected: ConfirmationBinding = { userId: 1, subject: 'kc-1', clientId: 'claude', tool: 'update_deal', args };

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof AppError ? error.code : 'not-app-error';
  }
  return undefined;
}

describe('Confirmations', () => {
  it('verifies its own token and returns the previewed version', () => {
    const confirmations = new Confirmations(SECRET);
    const { token } = confirmations.issue({ ...expected, version: 4 });
    expect(confirmations.verify(token, expected).ver).toBe(4);
  });

  it('ignores the token itself and the idempotency key when binding arguments', () => {
    const confirmations = new Confirmations(SECRET);
    const { token } = confirmations.issue({ ...expected, version: 1 });
    const retried = { ...args, confirmation_token: token, idempotency_key: 'abcdefgh' };
    expect(() => confirmations.verify(token, { ...expected, args: retried })).not.toThrow();
  });

  it('does not depend on argument order', () => {
    expect(argumentsHash({ a: 1, b: { c: 2, d: 3 } })).toBe(argumentsHash({ b: { d: 3, c: 2 }, a: 1 }));
  });

  it.each([
    ['another user', { ...expected, userId: 2 }],
    ['another sign-in account', { ...expected, subject: 'kc-2' }],
    ['another app', { ...expected, clientId: 'some-other-app' }],
    ['another tool', { ...expected, tool: 'delete_everything' }],
    ['other arguments', { ...expected, args: { ...args, stage: 'lost' } }],
  ])('refuses a token presented by %s', (_label, presented) => {
    const confirmations = new Confirmations(SECRET);
    const { token } = confirmations.issue({ ...expected, version: 1 });
    expect(codeOf(() => confirmations.verify(token, presented))).toBe('confirmation_invalid');
  });

  it('refuses an expired token', () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const confirmations = new Confirmations(SECRET, () => now);
    const { token } = confirmations.issue({ ...expected, version: 1 });
    now += 299_000;
    expect(codeOf(() => confirmations.verify(token, expected))).toBeUndefined();
    now += 2_000;
    expect(codeOf(() => confirmations.verify(token, expected))).toBe('confirmation_invalid');
  });

  it('refuses a token signed with another secret, and garbage', () => {
    const mine = new Confirmations(SECRET);
    const theirs = new Confirmations(`${SECRET}-other`);
    const { token } = theirs.issue({ ...expected, version: 1 });
    for (const bad of [token, 'x', 'a.b', 'a.b.c', '', `${token}x`]) {
      expect(codeOf(() => mine.verify(bad, expected))).toBe('confirmation_invalid');
    }
  });
});
