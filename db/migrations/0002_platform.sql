-- What the MCP layer needs around the CRM data: the audit log, idempotent writes, rate limits and
-- single-use confirmation tokens. All of it lives in Postgres so any number of server instances agree.

-- Every tool call and resource read, whatever its outcome. Append-only: nobody, the application included, can
-- change history. Free text people wrote is stored as length and fingerprint, not words (see platform/audit.ts).
CREATE TABLE audit_log (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  request_id      text NOT NULL,
  user_id         bigint REFERENCES users (id),
  actor           text NOT NULL,           -- CRM user's email, or the token's when no CRM user matched
  idp_subject     text,                    -- the caller's id at the identity provider
  client_id       text NOT NULL,           -- the OAuth client (app) that made the call
  operation       text NOT NULL,           -- tool name, or resource:<uri>
  arguments       jsonb NOT NULL,
  outcome         text NOT NULL CHECK (outcome IN (
                    'ok', 'error', 'denied', 'rate_limited', 'confirmation_requested', 'cancelled', 'replayed'
                  )),
  error           text,
  correlation_id  text,                    -- links the preview, confirmation and apply of one change
  duration_ms     integer NOT NULL CHECK (duration_ms >= 0)
);
CREATE INDEX audit_log_user_time ON audit_log (user_id, occurred_at DESC);
CREATE INDEX audit_log_correlation ON audit_log (correlation_id) WHERE correlation_id IS NOT NULL;
CREATE INDEX audit_log_time ON audit_log (occurred_at DESC);

CREATE FUNCTION audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only (% refused)', TG_OP USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER audit_log_no_update_delete BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();

-- A write tool called again with the same idempotency key returns the first result instead of writing twice.
-- request_hash catches a key reused for different arguments.
CREATE TABLE idempotency_keys (
  user_id       bigint NOT NULL REFERENCES users (id),
  key           text NOT NULL CHECK (length(key) BETWEEN 8 AND 100),
  tool          text NOT NULL,
  request_hash  text NOT NULL,
  response      jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
CREATE INDEX idempotency_keys_created ON idempotency_keys (created_at);

-- Fixed one-minute windows per caller and bucket (reads, writes). The caller is the identity-provider subject,
-- so callers without a CRM account are limited too.
CREATE TABLE rate_limit_windows (
  caller        text NOT NULL,
  bucket        text NOT NULL CHECK (bucket IN ('read', 'write')),
  window_start  timestamptz NOT NULL,
  hits          integer NOT NULL,
  PRIMARY KEY (caller, bucket, window_start)
);
CREATE INDEX rate_limit_windows_start ON rate_limit_windows (window_start);

-- Confirmation tokens (for clients without elicitation) are signed and short-lived; this table makes each
-- one usable once.
CREATE TABLE used_confirmations (
  token_id  uuid PRIMARY KEY,
  user_id   bigint NOT NULL REFERENCES users (id),
  used_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX used_confirmations_used ON used_confirmations (used_at);
