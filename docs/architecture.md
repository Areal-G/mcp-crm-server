# Architecture

## Pieces

```mermaid
flowchart LR
  host["MCP host<br/>(Claude Code, Claude, Inspector)"] -- "MCP over HTTP<br/>Bearer access token" --> app
  host -- "sign-in (auth code + PKCE)" --> kc["Keycloak<br/>realm acme"]
  subgraph server ["crm-mcp (Node 22)"]
    app["Express app<br/>host + origin checks, request ids"] --> auth["Bearer auth<br/>token verifier"]
    auth --> mcp["MCP handler<br/>one McpServer per request, tools by role"]
    mcp --> runner["Tool runner<br/>rate limit, principal, scope, audit"]
    runner --> crm["crm/ reads<br/>crm/changes/ writes"]
  end
  auth -. "JWKS" .-> kc
  crm --> pg[("Postgres<br/>as crm_app")]
  runner --> pg
  migrate["migrate (one-off)<br/>as owner"] --> pg
```

- **Keycloak** is the authorization server. It knows people and their realm roles (`crm-manager`, `crm-rep`,
  `crm-viewer`) and issues access tokens with the scopes `crm:read`, `crm:write`, `crm:audit` and the MCP endpoint as
  audience.
- **crm-mcp** is the resource server and the MCP server. It is stateless: any instance can serve any request, and
  everything that has to survive between requests (rate-limit windows, idempotency keys, used confirmation tokens,
  the audit log) lives in Postgres.
- **Postgres** holds the CRM and the platform tables. The server connects as `crm_app`; migrations and the demo seed
  run as the owner in a separate one-off container.

## A tool call, step by step

1. **Express** rejects requests for a Host it does not serve (DNS rebinding) and browser requests from an Origin it
   does not trust, and gives the request an id (`X-Request-Id`, also in every log line).
2. **Bearer auth** verifies the access token (`src/auth/verifier.ts`): signature from the issuer's JWKS (RS256, PS256, ES256 or EdDSA; never `none` or HMAC),
   `iss`, `aud` = this endpoint (RFC 8707), `exp`, token type (`at+jwt` header or Keycloak's `typ: Bearer`), an
   authorized party (`azp`), a verified email, and the client allow-list when one is set. A bad token gets 401 with
   `WWW-Authenticate: Bearer ... resource_metadata="..."` (RFC 9728), a missing `crm:read` gets 403
   `insufficient_scope`, and a valid token without any CRM role gets 403 before any MCP work. An unreachable key server
   is a 500, not a 401, so an outage does not look like a bad token.
3. **The MCP handler** builds an `McpServer` for the request with only the tools the caller's role can use: viewers get
   the read tools, reps and managers also the write tools, managers also `recent_audit_events`. Write and audit tools
   declare their scope, and the SDK answers a token without it with a 403 step-up challenge naming the scope.
4. **The tool runner** (`src/mcp/runner.ts`) wraps every tool:
   - rate limit per sign-in account (or per email in stdio mode), checked before anything else touches the database;
   - resolve the principal: the CRM user for the token's email, active, bound to this sign-in account
     (`users.idp_subject`, set on first use; another account with the same email is refused);
   - check the scope again, then run the tool;
   - write the audit row. For writes the row is written by the write itself, inside its transaction
     (`auditOk`), so a change and its record commit or roll back together. Refusals and errors are audited after.
   - turn errors into tool errors a model can act on (`[code] message`, then a JSON line). An unexpected error
     becomes "Something went wrong on the server (request <id>). Nothing was changed." and a log entry with that id.

## Confirming a change

```mermaid
sequenceDiagram
  participant M as Model
  participant H as Host (app)
  participant S as crm-mcp
  participant P as Person
  M->>S: update_deal {deal_id, stage, amount}
  S->>S: plan the change (rules, permissions), read deal version
  S-->>H: input_required: "Update ... stage Proposal → Negotiation ... Apply this change?"<br/>+ signed requestState {user, subject, client, args hash, version, issued at}
  H->>P: shows the question
  P->>H: Yes
  H->>S: update_deal (same arguments) + answer + requestState
  S->>S: verify state (signature, same person/app/arguments, under 15 min)
  S->>S: lock the deal, check the version, re-check permissions
  S->>S: update + stage history + audit row, one transaction
  S-->>M: status updated, the deal as it is now
```

The question and the change are two audit rows that share a correlation id. If the deal changed while the person
was deciding, the answer is `conflict` and nothing is applied. On connections older than MCP 2026-07-28 the SDK
delivers the same question as an `elicitation/create` request.

A host that cannot show questions is refused by default (`CONFIRMATION_MODE=elicitation_only`). With
`token_fallback`, the first call returns the summary and a single-use confirmation token instead (HMAC-signed,
5 minutes, bound to the same things as the request state). The token's id is recorded in `used_confirmations` in the
same transaction as the change, so a token works once even when several confirmations race.

## Data

```mermaid
erDiagram
  users ||--o{ companies : owns
  companies ||--o{ contacts : employs
  companies ||--o{ deals : has
  users ||--o{ deals : owns
  deals ||--o{ deal_stage_changes : history
  companies ||--o{ activities : about
  deals |o--o{ activities : about
  companies ||--o{ tasks : about
  deals |o--o{ tasks : about
  users ||--o{ tasks : assigned
```

Rules the database enforces, whatever the application does:

- a deal's primary contact, an activity's contact and deal, and a task's deal belong to the same company (composite
  foreign keys);
- a deal is closed exactly when it is won or lost, and lost exactly when it has a reason (checks);
- money is `bigint` cents and dates are `date`; every connection runs in UTC;
- the audit log cannot be updated, deleted or truncated (triggers), and `crm_app` has no grant to try.

Platform tables: `audit_log`, `idempotency_keys` (per user, 24 hours), `rate_limit_windows` (one row per caller,
bucket and minute), `used_confirmations` (1 day). A housekeeping timer removes expired rows every 10 minutes.

## Roles and permissions

|                                                              | viewer |       rep       |             manager             |
| ------------------------------------------------------------ | :----: | :-------------: | :-----------------------------: |
| Read companies, contacts, deals, activities, tasks, pipeline |   ✓    |        ✓        |                ✓                |
| Create deals, log activities, create tasks                   |        |  own accounts   |           any account           |
| Assign tasks or deals to someone else                        |        |                 |                ✓                |
| Change a deal                                                |        | own, open deals | any deal, including closed ones |
| Complete a task                                              |        |    own tasks    |            any task             |
| Read the audit log                                           |        |                 |      ✓ (with `crm:audit`)       |

A role comes from the token (Keycloak realm roles); every write also needs the `crm:write` scope, so a manager's
read-only token stays read-only. In stdio mode the role comes from `CRM_STDIO_ROLE`.

## Choices and trade-offs

- **One `McpServer` per request.** The SDK's handler builds a server from a factory for every request, which is what
  lets the tool list follow the caller's role. It is cheap next to the database round trips: a whole tool call
  takes about 10 ms at the median (see the README).
- **Rate limits in Postgres**, not in memory, so they hold across instances. One upsert per call; at this server's
  scale that is cheaper than running Redis.
- **Signed request state instead of server-side sessions** for confirmations: no sticky sessions, nothing to expire
  on the server, and the 15-minute window is checked from the signed timestamp.
- **Keycloak for the demo** because it is a real OIDC server that runs locally for free. Nothing in the code is
  Keycloak-specific except reading realm roles from `realm_access.roles`, which is one function
  (`identityFromAuthInfo`).
