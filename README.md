# mcp-crm-server

A remote [MCP](https://modelcontextprotocol.io) server that lets a sales team work in their CRM from Claude (or any
MCP host): look up accounts, review the pipeline, log calls, create tasks and move deals. It is built the way a
company would need it before letting an AI assistant touch sales data:

- **Real sign-in.** The server is an OAuth 2.1 resource server. People sign in through the company's identity
  provider (Keycloak here); the server checks every access token's signature, issuer, audience (RFC 8707), type and
  client, and points clients to the right sign-in with RFC 9728 metadata.
- **Roles decide what each person can see and do.** Viewers read, reps change their own accounts, managers change
  any deal and read the audit log. Each person only sees the tools their role allows.
- **Nothing changes without the person's yes.** Before a deal is changed, the person's app shows them a plain summary
  ("stage Proposal → Negotiation; amount $87,000 → $92,000. Apply this change?") and the change is applied only if they
  accept, exactly as previewed, and only if nobody else changed the deal meanwhile.
- **Everything is on the record.** Every call, refusal and confirmation goes into an append-only audit log, written in
  the same transaction as the change it describes.

![A scripted session: a manager reviews the pipeline, a rep confirms a deal change, a refusal, the audit trail](docs/img/demo-session.png)

Made-up company, made-up data (Acme and its customers), no paid services. Everything runs locally with Docker.

## Run it in 2 minutes

Needs Docker. From the repository folder:

```sh
sh scripts/init-env.sh            # writes .env with random local passwords
docker compose up -d --build --wait
```

This starts Postgres, Keycloak (the sign-in server, with five demo people) and the MCP server on
`http://localhost:3000/mcp`. A one-off `migrate` step creates the schema and the demo data first.

See it work with the scripted session from the screenshot (needs Node 22):

```sh
npm ci
npm run demo
```

Demo people (password: `CRM_DEMO_PASSWORD` in `.env`):

| User         | Role          | Can                                                  |
| ------------ | ------------- | ---------------------------------------------------- |
| `maya`       | sales manager | everything, including the audit log                  |
| `leo`, `ava` | sales reps    | read everything, change their own accounts and deals |
| `nina`       | viewer        | read only                                            |
| `eve`        | none          | signs in, but has no CRM access                      |

### Connect Claude Code

```sh
claude mcp add --transport http --client-id crm-mcp-client crm http://localhost:3000/mcp
```

Claude Code opens the Keycloak sign-in page, then a consent screen listing the CRM permissions it asked for. Sign in
as one of the demo people and ask, for example, "Which of my deals have gone quiet?" or "Move the Willow Creek deal to
negotiation".

### Connect Claude Desktop (local mode, no sign-in)

For one person on their own machine there is also a stdio mode: the process runs as one configured CRM user.
With the stack running, add this to `claude_desktop_config.json` (put the `APP_DB_PASSWORD` value from `.env` in
the URL):

```json
{
  "mcpServers": {
    "crm": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "--network",
        "mcp-crm_default",
        "-e",
        "DATABASE_URL=postgres://crm_app:APP_DB_PASSWORD@postgres:5432/crm",
        "-e",
        "SIGNING_SECRET=a-long-random-value-of-at-least-32-characters",
        "-e",
        "CRM_STDIO_USER_EMAIL=leo@acme.test",
        "-e",
        "CRM_STDIO_ROLE=rep",
        "mcp-crm-crm-mcp",
        "node",
        "dist/main-stdio.js"
      ]
    }
  }
}
```

## What it offers

| Tool                                                          | Who            | What it does                                                                                          |
| ------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------- |
| `search_companies`, `get_company`                             | everyone       | Find accounts; one account with its contacts, deals and recent activity                               |
| `search_contacts`                                             | everyone       | People at customer companies                                                                          |
| `list_deals`, `get_deal`                                      | everyone       | Pipeline with filters (stage, owner, quiet for N days, closing by, amount); one deal with its history |
| `list_activities`, `list_tasks`                               | everyone       | Calls, emails, meetings and notes; open and overdue follow-ups                                        |
| `pipeline_summary`                                            | everyone       | Open pipeline by stage, weighted forecast, quiet deals, last 90 days won/lost                         |
| `list_team_members`                                           | everyone       | Who is who, for "assign it to Ava"                                                                    |
| `create_deal`, `log_activity`, `create_task`, `complete_task` | reps, managers | Add to the CRM (reps only on accounts they own)                                                       |
| `update_deal`                                                 | reps, managers | Change stage, amount, close date or lost reason, after the person confirms                            |
| `recent_audit_events`                                         | managers       | Who did what, through which app, and what was refused                                                 |

Also a resource (`crm://pipeline/stages`, the stages and their win probabilities) and a prompt
(`weekly_pipeline_review`, a read-only review for one person or the team, filled in with today's date).

## Design decisions

**Confirmation in the person's app, not the model's word.** `update_deal` answers its first call with MCP's
`input_required` and a yes/no question for the person. The pending change travels in signed request state bound to the
person, the sign-in account, the app, a hash of the exact arguments and the deal's version, so a confirmed change is
the previewed change and cannot land on top of someone else's edit. Clients that cannot ask are refused by default.
`CONFIRMATION_MODE=token_fallback` lets them confirm with a single-use token instead, which proves less (the model
carries it) and is off unless chosen.

**Defence in depth on access.** Tokens are checked for signature, issuer, audience, expiry, token type (`at+jwt` or
Keycloak's `Bearer`), a verified email and, optionally, an allow-list of client apps. A CRM user is bound to the first
sign-in account that used their email; another account with the same email is refused. Write and audit tools ask for
the `crm:write` / `crm:audit` scope with a 403 step-up challenge before running. Inside, every tool checks the role
again, and the database role the server runs as (`crm_app`) cannot delete records, change the schema or rewrite the
audit log.

**The database keeps the rules too.** Composite foreign keys make "this contact works at this deal's company"
impossible to break, a lost deal must have a reason, a deal is closed exactly when it is won or lost, and triggers make
the audit log append-only even for the table owner. Money is integer cents; amounts with fractions of a cent are
refused rather than rounded.

**Safe to retry.** Writes take an optional idempotency key: a retried call returns the first result instead of
applying twice, even when the retries race. Keys are per person, and reusing one for a different change is an error.

**Text people wrote is data.** Activity notes and lost reasons reach the model, so they are stored without invisible
or direction-changing characters, quoted on one line wherever the server writes its own sentences, and the server's
instructions tell the model to treat them as data. The audit log keeps a fingerprint of free text, not the text.

**Errors a model can act on.** A refusal reads like `[forbidden] Only the owner of this deal or a sales manager can
change it.` or `[not_found] Deal 999 does not exist. Find deal ids with list_deals or get_company.`, with a JSON line
for programs.

More in [docs/architecture.md](docs/architecture.md); operating it in [docs/runbook.md](docs/runbook.md).

## Measured

On a laptop (12 cores, Docker Desktop), against the Docker stack, end to end over HTTP: token check, rate limit,
role lookup, the query and the audit row. 300 sequential calls per tool after a warm-up (`npm run bench`):

| Tool               |     p50 |     p95 |     p99 |
| ------------------ | ------: | ------: | ------: |
| `search_companies` | 12.1 ms | 18.3 ms | 21.6 ms |
| `list_deals`       | 11.4 ms | 16.2 ms | 22.1 ms |
| `get_deal`         | 11.6 ms | 16.5 ms | 20.9 ms |
| `pipeline_summary` |  9.7 ms | 13.1 ms | 21.0 ms |
| `list_tasks`       | 14.5 ms | 35.5 ms | 49.1 ms |

Tests: 59 unit, 89 integration (each file on its own fresh Postgres database, the server running as `crm_app`), 6
end-to-end against the Docker stack with real Keycloak tokens. Among them: confirmation tokens and request state
tampered with on the wire, six confirmations racing for one token, concurrent retries with one idempotency key, a
change made while the person was deciding, a write whose audit row fails (the change rolls back), the database in
another time zone, and pagination that visits every row once.

## Running the tests

```sh
npm test                      # unit
docker run -d --name crm-test-pg -p 127.0.0.1:55433:5432 \
  -e POSTGRES_USER=crm_owner -e POSTGRES_PASSWORD=local-test -e POSTGRES_DB=crm postgres:17-alpine
TEST_DATABASE_URL=postgres://crm_owner:local-test@127.0.0.1:55433/crm npm run test:integration
```

The end-to-end tests run in CI against the compose stack; see `.github/workflows/ci.yml` for the command.

![All test suites passing: 59 unit and 89 integration tests, then 6 end-to-end tests against the Docker stack](docs/img/test-run.png)

To work on the server with reload, keep Postgres and Keycloak running, stop the container and run it from source
(`.env` from `scripts/init-env.sh` has what it needs):

```sh
docker compose stop crm-mcp
npm run dev
```

## Layout

```
src/
  auth/        token verification, roles
  crm/         CRM reads; crm/changes/ the writes and their rules
  platform/    errors, audit, rate limits, idempotency, confirmations, cursors, text
  mcp/         tool, resource and prompt registration; the runner every tool call goes through
  http/        Express app: auth, host and origin checks, health, request ids
  db/          pool, migrations runner, demo seed
db/migrations/ schema, platform tables, the crm_app role
keycloak/      the demo realm
test/          unit, integration (real Postgres), e2e (the Docker stack)
```

Built with the MCP TypeScript SDK v2, Express 5, Postgres 17, zod and jose.
