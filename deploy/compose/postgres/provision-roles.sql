-- Gives the runtime roles their login and password (F-03, T1). Run by the
-- one-shot `db-provision` service as `postgres`, after `migrate` created the roles.
-- Passwords come from the environment (\getenv), never from a command line, and
-- nothing printed here contains a value. Safe to run repeatedly: it only resets
-- the passwords to the values in .env.
\set ON_ERROR_STOP on

-- Keep passwords out of the server log, even when a statement fails (rule 15).
SET log_statement = 'none';
SET log_min_error_statement = panic;

\getenv api_password API_DB_PASSWORD
\getenv platform_password PLATFORM_DB_PASSWORD
\getenv provisioner_password PROVISIONER_DB_PASSWORD
\getenv robot_link_password ROBOT_LINK_DB_PASSWORD
\getenv ingest_password INGEST_DB_PASSWORD
\getenv worker_password WORKER_DB_PASSWORD

-- \getenv sets nothing for a missing variable and does not stop, so check here.
\if :{?api_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: API_DB_PASSWORD is not set'; END $$;
\endif
\if :{?platform_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: PLATFORM_DB_PASSWORD is not set'; END $$;
\endif
\if :{?provisioner_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: PROVISIONER_DB_PASSWORD is not set'; END $$;
\endif
\if :{?robot_link_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: ROBOT_LINK_DB_PASSWORD is not set'; END $$;
\endif
\if :{?ingest_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: INGEST_DB_PASSWORD is not set'; END $$;
\endif
\if :{?worker_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: WORKER_DB_PASSWORD is not set'; END $$;
\endif

SELECT length(:'api_password') > 0 AS api_ok, length(:'platform_password') > 0 AS platform_ok,
  length(:'provisioner_password') > 0 AS provisioner_ok,
  length(:'robot_link_password') > 0 AS robot_link_ok,
  length(:'ingest_password') > 0 AS ingest_ok,
  length(:'worker_password') > 0 AS worker_ok \gset
\if :api_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: API_DB_PASSWORD is empty'; END $$;
\endif
\if :platform_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: PLATFORM_DB_PASSWORD is empty'; END $$;
\endif
\if :provisioner_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: PROVISIONER_DB_PASSWORD is empty'; END $$;
\endif
\if :robot_link_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: ROBOT_LINK_DB_PASSWORD is empty'; END $$;
\endif
\if :ingest_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: INGEST_DB_PASSWORD is empty'; END $$;
\endif
\if :worker_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'db-provision: WORKER_DB_PASSWORD is empty'; END $$;
\endif

ALTER ROLE humanagi_api LOGIN PASSWORD :'api_password';
ALTER ROLE humanagi_platform LOGIN PASSWORD :'platform_password';
ALTER ROLE humanagi_provisioner LOGIN PASSWORD :'provisioner_password';
ALTER ROLE humanagi_robot_link LOGIN PASSWORD :'robot_link_password';
ALTER ROLE humanagi_ingest LOGIN PASSWORD :'ingest_password';
ALTER ROLE humanagi_worker LOGIN PASSWORD :'worker_password';

\echo 'db-provision: logins set for humanagi_api, humanagi_platform, humanagi_provisioner, humanagi_robot_link, humanagi_ingest and humanagi_worker.'
