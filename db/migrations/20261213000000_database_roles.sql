-- Database roles for tenancy (F-03, ADR-0037). Runs as `postgres`.
--   humanagi_owner      owns schema app and everything in it; never logs in
--   humanagi_tenant_rw  the only role with access to tenant tables; never logs in
--   humanagi_api        the API's login; switches to humanagi_tenant_rw inside db.tx
--   humanagi_platform   platform tables (tenants, persons) only
-- Logins and passwords are set by db-provision (deploy/compose/postgres/provision-roles.sql),
-- never here. Roles belong to the cluster, so this migration tolerates roles that
-- already exist.
-- migrate:up
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['humanagi_owner', 'humanagi_tenant_rw', 'humanagi_api', 'humanagi_platform'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB', r);
    END IF;
  END LOOP;
END
$$;

-- INHERIT FALSE: humanagi_api gets the tenant role's rights only after SET ROLE,
-- which db.tx does with SET LOCAL ROLE (T5).
GRANT humanagi_tenant_rw TO humanagi_api WITH INHERIT FALSE, SET TRUE;

CREATE SCHEMA app AUTHORIZATION humanagi_owner;
GRANT USAGE ON SCHEMA app TO humanagi_api, humanagi_tenant_rw, humanagi_platform;

-- Extensions (PostGIS, TimescaleDB) stay in schema public, reached through
-- search_path. PostgreSQL 15 and later already deny CREATE on public to these roles.
ALTER ROLE humanagi_api SET search_path = app, public;
ALTER ROLE humanagi_api SET statement_timeout = '30s';
ALTER ROLE humanagi_api SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE humanagi_platform SET search_path = app, public;

-- Functions are executable by PUBLIC by default; each function grants EXECUTE
-- only to the roles that need it.
ALTER DEFAULT PRIVILEGES FOR ROLE humanagi_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
