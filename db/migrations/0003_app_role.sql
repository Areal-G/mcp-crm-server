-- The role the running server connects as. It owns nothing and can do only what the tools need, so a bug or an
-- injected query in the server cannot drop tables, rewrite the audit log or delete CRM history.
-- Migrations and the demo seed run as the database owner instead (the `migrate` service in docker-compose.yml).
-- The role is created without a password; `npm run db:migrate` sets one from APP_DB_PASSWORD when it is given.

-- Roles belong to the whole Postgres cluster, so another database may have created it already (or be creating it
-- right now: the exception handler covers that race).
DO $$
BEGIN
  CREATE ROLE crm_app NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
  NULL;
END
$$;

GRANT USAGE ON SCHEMA public TO crm_app;

-- CRM data: read everything; change only what the tools change. Nothing is ever deleted.
GRANT SELECT ON users, companies, contacts, deal_stages, deals, deal_stage_changes, activities, tasks TO crm_app;
GRANT UPDATE (idp_subject) ON users TO crm_app;
GRANT INSERT, UPDATE ON deals, tasks TO crm_app;
GRANT INSERT ON activities, deal_stage_changes TO crm_app;

-- The audit log: append and read, never change (the triggers in 0002 refuse it for the owner too).
GRANT SELECT, INSERT ON audit_log TO crm_app;

-- Platform tables the server manages itself, including the housekeeping deletes.
GRANT SELECT, INSERT, DELETE ON idempotency_keys, used_confirmations TO crm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limit_windows TO crm_app;

GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO crm_app;
