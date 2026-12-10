import { OAuthError } from '@modelcontextprotocol/server';
import type { JWTVerifyGetKey } from 'jose';
import { describe, expect, it } from 'vitest';
import { createTokenVerifier, identityFromAuthInfo } from '../../src/auth/verifier.js';
import { createTestIssuer, ISSUER, RESOURCE, type TokenClaims } from '../support/tokens.js';

async function verify(overrides: Partial<TokenClaims>, allowedClientIds: string[] = []) {
  const issuer = await createTestIssuer();
  const verifier = createTokenVerifier({ issuer: ISSUER, audience: RESOURCE, keys: issuer.keys, allowedClientIds });
  const token = await issuer.sign({ email: 'leo@acme.test', roles: ['crm-rep'], ...overrides });
  return { token, result: await verifier.verifyAccessToken(token).catch((caught: unknown) => caught) };
}

describe('createTokenVerifier', () => {
  it('returns scopes, client, expiry, resource and the verified identity', async () => {
    const { result } = await verify({ email: 'Leo@Acme.test', scope: 'openid crm:read', sub: 'kc-123' });
    const info = result as Awaited<ReturnType<ReturnType<typeof createTokenVerifier>['verifyAccessToken']>>;
    expect(info.scopes).toEqual(['openid', 'crm:read']);
    expect(info.clientId).toBe('test-client');
    expect(info.resource?.href).toBe(RESOURCE);
    expect(info.expiresAt).toBeGreaterThan(Date.now() / 1000);
    expect(identityFromAuthInfo(info)).toEqual({
      subject: 'kc-123',
      email: 'leo@acme.test',
      name: 'Leo',
      roles: ['crm-rep'],
    });
  });

  it('accepts RFC 9068 access tokens marked in the header', async () => {
    const { result } = await verify({ typ: null, headerTyp: 'at+jwt' });
    expect(result).not.toBeInstanceOf(Error);
  });

  it.each([
    ['wrong audience', { aud: 'https://other.test/mcp' }, 'aud'],
    ['wrong issuer', { iss: 'https://evil.test' }, 'iss'],
    ['expired', { expiresIn: 1 }, 'expired'],
    ['unverified email', { emailVerified: false }, 'verified email'],
    ['an ID token', { typ: 'ID' }, 'not an access token'],
    ['no token type', { typ: null }, 'not an access token'],
  ])('rejects a token with %s as invalid_token', async (_label, overrides, reason) => {
    const { token, result } = await verify(overrides);
    expect(result).toBeInstanceOf(OAuthError);
    expect((result as Error).message).toContain(reason);
    // Never echo the token back.
    expect((result as Error).message).not.toContain(token.slice(0, 20));
  });

  it('accepts only allow-listed client apps when a list is configured', async () => {
    expect((await verify({ azp: 'crm-mcp' }, ['crm-mcp'])).result).not.toBeInstanceOf(Error);
    const refused = (await verify({ azp: 'some-other-app' }, ['crm-mcp'])).result;
    expect(refused).toBeInstanceOf(OAuthError);
    expect((refused as Error).message).toContain('app');
  });

  it('treats a token with an unsupported critical header as a bad token, not an outage', async () => {
    const issuer = await createTestIssuer();
    const verifier = createTokenVerifier({ issuer: ISSUER, audience: RESOURCE, keys: issuer.keys });
    const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    const [, payload, signature] = (await issuer.sign({ email: 'leo@acme.test' })).split('.');
    const token = `${encode({ alg: 'RS256', crit: ['x-unknown'], 'x-unknown': 1 })}.${payload}.${signature}`;
    expect(await verifier.verifyAccessToken(token).catch((caught: unknown) => caught)).toBeInstanceOf(OAuthError);
  });

  it('reports an unreachable key server as a server error, not a bad token', async () => {
    const issuer = await createTestIssuer();
    const unreachable: JWTVerifyGetKey = () => Promise.reject(new TypeError('fetch failed'));
    const verifier = createTokenVerifier({ issuer: ISSUER, audience: RESOURCE, keys: unreachable });
    const error = await verifier
      .verifyAccessToken(await issuer.sign({ email: 'leo@acme.test' }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(OAuthError);
  });
});
