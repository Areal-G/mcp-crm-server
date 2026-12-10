import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthTokenVerifier } from '@modelcontextprotocol/server';
import { errors as joseErrors, jwtVerify, type JWTVerifyGetKey, type JWTVerifyResult } from 'jose';
import * as z from 'zod';

/**
 * Verifies access tokens issued by the identity provider (Keycloak in this repo, any OIDC provider in general).
 * This server is only an OAuth *resource server*: it never sees passwords and never issues tokens.
 *
 * A token is accepted only if it is signed by the provider's current keys, comes from the expected issuer, names
 * this server in `aud` (so a token minted for another API cannot be replayed here), has not expired, is an access
 * token (not an ID or refresh token), was issued to an allowed client app, and belongs to a person with a
 * verified email address.
 */

const ALGORITHMS = ['RS256', 'PS256', 'ES256', 'EdDSA'];

/** The claims this server reads. Anything else in the token is ignored. */
const Claims = z.object({
  sub: z.string().min(1),
  exp: z.number().int(),
  typ: z.string().optional(),
  azp: z.string().min(1).optional(),
  client_id: z.string().min(1).optional(),
  scope: z.string().default(''),
  email: z.email().optional(),
  email_verified: z.boolean().optional(),
  name: z.string().optional(),
  realm_access: z.object({ roles: z.array(z.string()).default([]) }).optional(),
});

/** Identity details handed to the MCP layer through AuthInfo.extra. */
export interface TokenIdentity {
  subject: string;
  email: string;
  name: string | undefined;
  roles: string[];
}

export interface VerifierOptions {
  issuer: string;
  /** This server's resource identifier: its MCP endpoint URL. */
  audience: string;
  keys: JWTVerifyGetKey;
  /** OAuth clients allowed to call this server. Empty means any client the issuer trusts for this audience. */
  allowedClientIds?: readonly string[];
}

export function createTokenVerifier({
  issuer,
  audience,
  keys,
  allowedClientIds = [],
}: VerifierOptions): OAuthTokenVerifier {
  const resource = new URL(audience);
  const allowed = new Set(allowedClientIds);
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let verified: JWTVerifyResult;
      try {
        verified = await jwtVerify(token, keys, {
          issuer,
          audience,
          algorithms: ALGORITHMS,
          clockTolerance: 30,
          requiredClaims: ['exp', 'sub'],
        });
      } catch (error) {
        throw tokenOrServerError(error);
      }

      const parsed = Claims.safeParse(verified.payload);
      if (!parsed.success) throw new OAuthError(OAuthErrorCode.InvalidToken, 'The token is missing required claims.');
      const claims = parsed.data;
      // RFC 9068 access tokens say so in the header; Keycloak marks them with typ "Bearer" in the payload.
      const isAccessToken =
        verified.protectedHeader.typ?.toLowerCase() === 'at+jwt' || claims.typ?.toLowerCase() === 'bearer';
      if (!isAccessToken) throw new OAuthError(OAuthErrorCode.InvalidToken, 'The token is not an access token.');
      const clientId = claims.azp ?? claims.client_id;
      if (!clientId) throw new OAuthError(OAuthErrorCode.InvalidToken, 'The token does not name its client.');
      if (allowed.size > 0 && !allowed.has(clientId)) {
        throw new OAuthError(
          OAuthErrorCode.InvalidToken,
          'The token was issued to an app this server does not accept.',
        );
      }
      if (!claims.email || claims.email_verified !== true) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'The token has no verified email address.');
      }

      const identity: TokenIdentity = {
        subject: claims.sub,
        email: claims.email.toLowerCase(),
        name: claims.name,
        roles: claims.realm_access?.roles ?? [],
      };
      return {
        token,
        clientId,
        scopes: claims.scope.split(' ').filter(Boolean),
        expiresAt: claims.exp,
        resource,
        extra: { identity },
      };
    },
  };
}

/**
 * A bad token is the caller's problem (401, sign in again). A key server that cannot be reached is ours: it must
 * not tell every client its token is invalid, so it surfaces as a server error (500) and is logged.
 */
function tokenOrServerError(error: unknown): Error {
  const invalid = (message: string): OAuthError => new OAuthError(OAuthErrorCode.InvalidToken, message);
  if (error instanceof joseErrors.JWTExpired) return invalid('The token has expired.');
  if (error instanceof joseErrors.JWTClaimValidationFailed)
    return invalid(`The token's ${error.claim} claim is not accepted.`);
  if (error instanceof joseErrors.JWSSignatureVerificationFailed) return invalid('The token signature is not valid.');
  if (error instanceof joseErrors.JWKSNoMatchingKey) return invalid('The token was signed with an unknown key.');
  if (error instanceof joseErrors.JOSEAlgNotAllowed)
    return invalid('The token uses a signing algorithm that is not allowed.');
  // Only a key server we cannot reach or read is our problem; any other JOSE error is about the token itself.
  if (error instanceof joseErrors.JOSEError && !isKeyServerProblem(error)) return invalid('The token is not valid.');
  return new Error('Token verification is unavailable: the signing keys could not be fetched.', { cause: error });
}

function isKeyServerProblem(error: joseErrors.JOSEError): boolean {
  return error instanceof joseErrors.JWKSTimeout || error instanceof joseErrors.JWKSInvalid;
}

export function identityFromAuthInfo(authInfo: AuthInfo | undefined): TokenIdentity | undefined {
  const identity = authInfo?.extra?.identity;
  return identity && typeof identity === 'object' ? (identity as TokenIdentity) : undefined;
}
