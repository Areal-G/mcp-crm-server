-- The CRM's data: people, companies, contacts, deals, activities and tasks.
-- Rules that must hold whatever the application does live here, not only in code:
-- a deal's stage and its closing fields agree, an activity on a deal belongs to the deal's company,
-- money is whole cents and never negative.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- People who use the CRM. Their role (viewer, rep, manager) comes from the identity provider on every request;
-- this table is the CRM's own record of who they are. The first sign-in matches them by verified email and binds
-- the identity-provider account (idp_subject); after that only that account is accepted, so a reused or re-created
-- email address cannot inherit someone's deals.
CREATE TABLE users (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email        text NOT NULL UNIQUE CHECK (email = lower(email)),
  full_name    text NOT NULL,
  title        text NOT NULL,
  active       boolean NOT NULL DEFAULT true,
  idp_subject  text UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE companies (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text NOT NULL,
  domain      text UNIQUE,
  industry    text NOT NULL,
  employees   integer NOT NULL CHECK (employees > 0),
  country     char(2) NOT NULL CHECK (country = upper(country)),
  owner_id    bigint NOT NULL REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX companies_name_trgm ON companies USING gin (name gin_trgm_ops);
CREATE INDEX companies_owner ON companies (owner_id);

CREATE TABLE contacts (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id  bigint NOT NULL REFERENCES companies (id),
  full_name   text NOT NULL,
  email       text NOT NULL UNIQUE CHECK (email = lower(email)),
  job_title   text NOT NULL,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, company_id)
);
CREATE INDEX contacts_company ON contacts (company_id);
CREATE INDEX contacts_name_trgm ON contacts USING gin (full_name gin_trgm_ops);

CREATE TYPE deal_stage AS ENUM ('lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost');

-- Reference data: the order of the pipeline and the probability used for the weighted forecast.
CREATE TABLE deal_stages (
  stage        deal_stage PRIMARY KEY,
  position     smallint NOT NULL UNIQUE,
  probability  numeric(3, 2) NOT NULL CHECK (probability BETWEEN 0 AND 1),
  is_closed    boolean NOT NULL,
  description  text NOT NULL
);
INSERT INTO deal_stages (stage, position, probability, is_closed, description) VALUES
  ('lead',        1, 0.10, false, 'A possible opportunity nobody has qualified yet'),
  ('qualified',   2, 0.25, false, 'Need, budget and decision maker confirmed'),
  ('proposal',    3, 0.50, false, 'A proposal or quote has been sent'),
  ('negotiation', 4, 0.75, false, 'Terms are being negotiated'),
  ('won',         5, 1.00, true,  'Signed'),
  ('lost',        6, 0.00, true,  'Closed without a deal; the reason is recorded');

CREATE TABLE deals (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id           bigint NOT NULL REFERENCES companies (id),
  primary_contact_id   bigint,
  owner_id             bigint NOT NULL REFERENCES users (id),
  name                 text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  stage                deal_stage NOT NULL DEFAULT 'lead' REFERENCES deal_stages (stage),
  amount_cents         bigint NOT NULL CHECK (amount_cents >= 0),
  expected_close_date  date NOT NULL,
  lost_reason          text,
  closed_at            timestamptz,
  last_activity_at     timestamptz,
  version              integer NOT NULL DEFAULT 1,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, company_id),
  -- The primary contact works at the deal's company.
  CONSTRAINT deal_contact_at_company FOREIGN KEY (primary_contact_id, company_id) REFERENCES contacts (id, company_id),
  CONSTRAINT lost_needs_reason CHECK ((stage = 'lost') = (lost_reason IS NOT NULL)),
  CONSTRAINT closed_iff_won_or_lost CHECK ((stage IN ('won', 'lost')) = (closed_at IS NOT NULL))
);
CREATE INDEX deals_owner_stage ON deals (owner_id, stage);
CREATE INDEX deals_stage_close ON deals (stage, expected_close_date);
CREATE INDEX deals_company ON deals (company_id, expected_close_date);

CREATE TABLE deal_stage_changes (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  deal_id     bigint NOT NULL REFERENCES deals (id),
  from_stage  deal_stage,
  to_stage    deal_stage NOT NULL,
  changed_by  bigint NOT NULL REFERENCES users (id),
  changed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deal_stage_changes_deal ON deal_stage_changes (deal_id, changed_at);

CREATE TYPE activity_kind AS ENUM ('note', 'call', 'meeting', 'email');

CREATE TABLE activities (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id   bigint NOT NULL REFERENCES companies (id),
  deal_id      bigint,
  contact_id   bigint,
  author_id    bigint NOT NULL REFERENCES users (id),
  kind         activity_kind NOT NULL,
  subject      text NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  body         text CHECK (length(body) <= 5000),
  occurred_at  timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- A deal or contact named on an activity belongs to the activity's company.
  CONSTRAINT activity_deal_at_company FOREIGN KEY (deal_id, company_id) REFERENCES deals (id, company_id),
  CONSTRAINT activity_contact_at_company FOREIGN KEY (contact_id, company_id) REFERENCES contacts (id, company_id)
);
CREATE INDEX activities_deal ON activities (deal_id, occurred_at DESC);
CREATE INDEX activities_company ON activities (company_id, occurred_at DESC);

CREATE TABLE tasks (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id    bigint NOT NULL REFERENCES companies (id),
  deal_id       bigint,
  assignee_id   bigint NOT NULL REFERENCES users (id),
  created_by    bigint NOT NULL REFERENCES users (id),
  subject       text NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  due_date      date NOT NULL,
  completed_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_deal_at_company FOREIGN KEY (deal_id, company_id) REFERENCES deals (id, company_id)
);
CREATE INDEX tasks_assignee_open ON tasks (assignee_id, due_date) WHERE completed_at IS NULL;
