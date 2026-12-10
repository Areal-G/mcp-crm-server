import { exportJWK, generateKeyPair, createLocalJWKSet, SignJWT, type JWK } from 'jose';

export const ISSUER = 'https://login.test/realms/acme';
export const RESOURCE = 'http://localhost/mcp';

export interface TokenClaims {
  email: string;
  roles?: string[];
  scope?: string;
  aud?: string;
  iss?: string;
  expiresIn?: string | number;
  emailVerified?: boolean;
  sub?: string;
  /** Payload typ; Keycloak access tokens say "Bearer". Pass null to leave it out. */
  typ?: string | null;
  /** Header typ, e.g. at+jwt for RFC 9068 access tokens. */
  headerTyp?: string;
  azp?: string;
}

/** A local stand-in for the identity provider: one signing key and its JWKS. */
export async function createTestIssuer() {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const keys = createLocalJWKSet({ keys: [jwk] });

  async function sign(claims: TokenClaims, key = privateKey): Promise<string> {
    return new SignJWT({
      email: claims.email,
      email_verified: claims.emailVerified ?? true,
      scope: claims.scope ?? 'openid crm:read crm:write',
      realm_access: { roles: claims.roles ?? [] },
      azp: claims.azp ?? 'test-client',
      name: claims.email.split('@')[0],
      ...(claims.typ === null ? {} : { typ: claims.typ ?? 'Bearer' }),
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key', ...(claims.headerTyp ? { typ: claims.headerTyp } : {}) })
      .setIssuer(claims.iss ?? ISSUER)
      .setAudience(claims.aud ?? RESOURCE)
      .setSubject(claims.sub ?? `sub-${claims.email}`)
      .setIssuedAt()
      .setExpirationTime(claims.expiresIn ?? '10m')
      .sign(key);
  }

  return { keys, sign };
}
