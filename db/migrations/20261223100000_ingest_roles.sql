-- ingest's database roles (F-12, build phase P2; design
-- docs/designs/F-12-upload-integrity.md §8; ADR-0037 and ADR-0044 notes).
--   humanagi_ingest_rw  ingest's tenant role: the upload tables, and reads of
--                       the robots and sensor-kit tables (granted with them in
--                       the next migration); no audit
--   humanagi_ingest     ingest's login: the certificate list
--                       (humanagi_robot_gateway) and the sweep functions
-- The login gets its password from db-provision (INGEST_DB_PASSWORD).
-- migrate:up

-- As postgres: roles belong to the cluster, so this tolerates existing ones.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['humanagi_ingest_rw', 'humanagi_ingest'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB', r);
    END IF;
  END LOOP;
END
$$;

-- The login holds the gateway role (the certificate function) and may switch to
-- its tenant role only by SET ROLE, which @humanagi/db's tx does (ADR-0044).
GRANT humanagi_robot_gateway TO humanagi_ingest WITH INHERIT TRUE, SET FALSE;
GRANT humanagi_ingest_rw TO humanagi_ingest WITH INHERIT FALSE, SET TRUE;
ALTER ROLE humanagi_ingest SET search_path = app, public;
ALTER ROLE humanagi_ingest SET statement_timeout = '30s';
ALTER ROLE humanagi_ingest SET idle_in_transaction_session_timeout = '60s';

SET LOCAL ROLE humanagi_owner;

GRANT USAGE ON SCHEMA app TO humanagi_ingest, humanagi_ingest_rw;
GRANT EXECUTE ON FUNCTION app.current_tenant() TO humanagi_ingest_rw;
-- The certificate list with each robot's site (F-08's recorded relaxation), now
-- shared with ingest, which checks the same certificates (F-12 §7).
GRANT EXECUTE ON FUNCTION app.robot_link_certificates() TO humanagi_ingest;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
