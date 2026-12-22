-- The worker's database roles (F-20a, build phase P2; design
-- docs/designs/F-20a-worker-runtime.md §3; ADR-0051).
--   humanagi_worker_rw  the worker's tenant role: the tenant-scoped job
--                       functions (next migration), app.job_enqueue and the
--                       audit append; no table rights in F-20a (each feature
--                       grants what its handlers need)
--   humanagi_worker     the worker's login: may only switch to its tenant role,
--                       and call the cross-tenant job functions (claim, cleanup,
--                       stats); no table rights
-- The login gets its password from db-provision (WORKER_DB_PASSWORD).
-- migrate:up

-- As postgres: roles belong to the cluster, so this tolerates existing ones.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['humanagi_worker_rw', 'humanagi_worker'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB', r);
    END IF;
  END LOOP;
END
$$;

-- The login may switch to its tenant role only by SET ROLE, which humanagi_db's
-- tx does (ADR-0051), and never inherits its rights.
GRANT humanagi_worker_rw TO humanagi_worker WITH INHERIT FALSE, SET TRUE;
ALTER ROLE humanagi_worker SET search_path = app, public;
ALTER ROLE humanagi_worker SET statement_timeout = '30s';
ALTER ROLE humanagi_worker SET idle_in_transaction_session_timeout = '60s';

SET LOCAL ROLE humanagi_owner;

GRANT USAGE ON SCHEMA app TO humanagi_worker, humanagi_worker_rw;
GRANT EXECUTE ON FUNCTION app.current_tenant() TO humanagi_worker_rw;
GRANT EXECUTE ON FUNCTION app.audit_append(text, text, bigint, text, uuid, text, jsonb) TO humanagi_worker_rw; -- audit-reviewed: F-20a, a job's audit rows are written as the system (ADR-0051)

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
