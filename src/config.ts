import * as z from 'zod';

const csv = z.string().transform((value) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
);

/** Values copied from an example file must never reach production. */
const PLACEHOLDER = /change[-_ ]?me|replace[-_ ]?me|example|placeholder|^x+$/i;
const Secret = z
  .string()
  .min(32, 'must be at least 32 characters')
  .refine(
    (value) => !PLACEHOLDER.test(value) && new Set(value).size >= 12,
    'looks like a placeholder; use a random value',
  );

const Common = z.object({
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** The runtime database role (crm_app); migrations run separately as the owner. */
  DATABASE_URL: z.string().min(1),
  /** How a change to a deal is confirmed. `elicitation_only` (default) applies a change only after the person
   *  confirms in their app; clients that cannot ask are refused. `token_fallback` also lets such clients confirm
   *  with a single-use token the model passes back, which proves less (see platform/confirmation.ts). */
  CONFIRMATION_MODE: z.enum(['elicitation_only', 'token_fallback']).default('elicitation_only'),
  /** Signs confirmation tokens and the state of pending confirmations. The same on every instance. */
  SIGNING_SECRET: Secret,
  RATE_LIMIT_READS_PER_MINUTE: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_WRITES_PER_MINUTE: z.coerce.number().int().positive().default(30),
});

const HttpEnv = Common.extend({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  /** The address clients use. The MCP endpoint is PUBLIC_URL + /mcp, and that is the protected resource. */
  PUBLIC_URL: z.url().default('http://localhost:3000'),
  /** Host names the server answers to (DNS rebinding protection). */
  ALLOWED_HOSTS: csv.default(['localhost', '127.0.0.1']),
  /** Browser origins (host names) allowed to call the endpoint. Requests without an Origin header are not affected. */
  ALLOWED_ORIGINS: csv.default(['localhost', '127.0.0.1']),
  /** Issuer of access tokens, exactly as it appears in the `iss` claim. */
  OIDC_ISSUER: z.url(),
  /** The issuer's signing keys. Defaults to the jwks_uri in the issuer's discovery document; set it when the
   *  server reaches the identity provider on another address than clients do (for example inside Docker). */
  OIDC_JWKS_URL: z.url().optional(),
  /** OAuth client ids (`azp`) allowed to call this server. Empty accepts any client the issuer trusts. */
  ALLOWED_CLIENT_IDS: csv.default([]),
});

export type HttpConfig = z.infer<typeof HttpEnv>;

export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  return parse(HttpEnv, env);
}

/** The protected resource: the MCP endpoint's URL. Access tokens must carry it in `aud` (RFC 8707). */
export function resourceUrl(config: Pick<HttpConfig, 'PUBLIC_URL'>): URL {
  return new URL('/mcp', config.PUBLIC_URL);
}

const StdioEnv = Common.extend({
  /** stdio has no tokens: the person running the process is this CRM user. For local use only. */
  CRM_STDIO_USER_EMAIL: z.email(),
  CRM_STDIO_ROLE: z.enum(['viewer', 'rep', 'manager']).default('rep'),
});

export type StdioConfig = z.infer<typeof StdioEnv>;

export function loadStdioConfig(env: NodeJS.ProcessEnv = process.env): StdioConfig {
  return parse(StdioEnv, env);
}

function parse<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv): z.infer<T> {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Name the variables, never their values: some are secrets.
    const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n  ${problems.join('\n  ')}`);
  }
  return result.data;
}
