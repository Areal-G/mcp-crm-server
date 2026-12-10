# Runbook

How to run, change and look after the server. Commands assume the Docker Compose stack in this repository; in
another deployment the same steps apply to your own containers.

## Configuration

| Variable                       | Default                 | Meaning                                                                         |
| ------------------------------ | ----------------------- | ------------------------------------------------------------------------------- |
| `DATABASE_URL`                 | required                | Connection string for `crm_app`, the runtime role                               |
| `SIGNING_SECRET`               | required                | 32+ random characters; signs pending confirmations. The same on every instance  |
| `OIDC_ISSUER`                  | required                | Token issuer, exactly as in the `iss` claim                                     |
| `OIDC_JWKS_URL`                | from discovery          | Where to fetch the issuer's keys, when the server reaches it on another address |
| `PUBLIC_URL`                   | `http://localhost:3000` | The address clients use; the protected resource is `PUBLIC_URL/mcp`             |
| `HOST`, `PORT`                 | `127.0.0.1`, `3000`     | Where to listen                                                                 |
| `ALLOWED_HOSTS`                | `localhost,127.0.0.1`   | Host names the server answers to                                                |
| `ALLOWED_ORIGINS`              | `localhost,127.0.0.1`   | Browser origins allowed to call it                                              |
| `ALLOWED_CLIENT_IDS`           | any                     | OAuth client ids (`azp`) allowed to call it                                     |
| `CONFIRMATION_MODE`            | `elicitation_only`      | `token_fallback` also accepts single-use tokens from hosts that cannot ask      |
| `RATE_LIMIT_READS_PER_MINUTE`  | `120`                   | Per sign-in account                                                             |
| `RATE_LIMIT_WRITES_PER_MINUTE` | `30`                    | Per sign-in account                                                             |
| `LOG_LEVEL`                    | `info`                  | pino level                                                                      |

The server refuses to start with a missing or invalid value and names the variable (never the value). A
`SIGNING_SECRET` that looks like a placeholder is refused.

Migrations and the demo seed take `DATABASE_URL` for the **owner**, plus `APP_DB_PASSWORD` (gives `crm_app` this
password and lets it sign in) and `SEED_DEMO_DATA=true` (demo data; never set it in production).

## Start, stop, upgrade

```sh
docker compose up -d --build --wait     # migrate runs first; crm-mcp starts after it succeeds
docker compose logs -f crm-mcp
docker compose down                     # keeps the data; add -v to delete it
```

On `SIGTERM` the server stops accepting MCP requests (`/readyz` turns 503), lets requests in flight finish, closes the
listener and the database pool, and exits; after 10 seconds it exits anyway.

**Upgrading** is: build, run `migrate` (it applies only new files, in order, each in a transaction, and refuses to run
if an already-applied file was edited), then roll the server. Migrations must stay compatible with the previous
server version for one release, because old and new instances run side by side during a rollout.

## Health

- `GET /healthz`: the process is up (no dependencies checked). Use for liveness.
- `GET /readyz`: the database answers and the server is not shutting down. Use for readiness.
- Every response carries `X-Request-Id`; every log line for that request has `requestId`. An error that says
  "Something went wrong on the server (request ...)" can be traced with that id.

## People and access

- **Add a person:** create them in the identity provider with a verified email and one of the realm roles
  `crm-viewer`, `crm-rep`, `crm-manager`, and add a row to `users` with the same email. Both are needed: the token
  says who they are and what role they have; the CRM row says they have an account.
- **Remove a person:** disable them in the identity provider and set `users.active = false`. Their tokens stop
  working at the next call (inactive users are refused), at most `accessTokenLifespan` (5 minutes) later at the
  identity provider.
- **"Signed in with a different sign-in account":** a CRM user is bound to the first sign-in account (`sub`) that used
  their email, so a second account that claims the same email cannot take over. When a person really changed
  accounts, clear the binding after checking it is them:
  `UPDATE users SET idp_subject = NULL WHERE email = '...';` (as the owner).
- **Allow a new app:** register it as a client in the identity provider and add its client id to
  `ALLOWED_CLIENT_IDS`.

## Secrets

- **`SIGNING_SECRET`**: changing it cancels pending confirmations (people are asked again); nothing else is lost.
  Set the new value on every instance at once.
- **`crm_app` password**: run `migrate` with a new `APP_DB_PASSWORD`, then restart the server with the new
  `DATABASE_URL`.
- **Identity provider keys**: rotated keys are picked up automatically from the JWKS endpoint.

## Looking into something

The audit log answers most questions. As a manager, ask the assistant ("what did Leo change today?") or use
`recent_audit_events`; in SQL:

```sql
-- Everything one person did in the last day
SELECT occurred_at, operation, outcome, error, client_id
  FROM audit_log WHERE actor = 'leo@acme.test' AND occurred_at > now() - interval '1 day'
 ORDER BY id DESC;

-- A confirmation and the change it led to
SELECT * FROM audit_log WHERE correlation_id = '...' ORDER BY id;

-- Refusals by reason this week
SELECT outcome, error, count(*) FROM audit_log
 WHERE outcome IN ('denied', 'rate_limited', 'error') AND occurred_at > now() - interval '7 days'
 GROUP BY 1, 2 ORDER BY 3 DESC;
```

The log keeps ids and choices as they were sent, a fingerprint (length and hash) of free text instead of the text,
and never confirmation tokens.

**Someone is rate limited:** the error tells them when to try again. If a real workload needs more, raise
`RATE_LIMIT_*_PER_MINUTE`; the limit is per sign-in account, so one person's script does not slow others.

**Many `conflict` errors:** two people (or a person and an integration) are editing the same deals. The change was
not applied; asking again shows the current values.

## Backups and retention

Back up Postgres as usual (`pg_dump`, or the provider's snapshots). The audit log only grows; if a retention period
applies, move old rows to cold storage with a job that runs as the owner and disables the trigger for that
transaction only, and record that it ran.
