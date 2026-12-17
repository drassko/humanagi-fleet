-- robot-link's core (F-08, build phase 2; design docs/designs/F-08-robot-link.md
-- §4; ADR-0037 note, ADR-0044, ADR-0045).
--   humanagi_robot_link_rw  robot-link's tenant role: presence (and, later,
--                           commands and telemetry) and the audit append only
--   humanagi_robot_link     robot-link's login: the certificate list
--                           (humanagi_robot_gateway) and the definer functions
-- app.robot_presence holds each robot's connection and latest state. Two
-- definer functions serve robot-link across tenants: the certificate list with
-- each robot's site, and the start-up reset of presence.
-- migrate:up

-- As postgres: roles belong to the cluster, so this tolerates existing ones.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['humanagi_robot_link_rw', 'humanagi_robot_link'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB', r);
    END IF;
  END LOOP;
END
$$;

-- The login holds the gateway role (the certificate function) and may switch to
-- its tenant role only by SET ROLE, which @humanagi/db's tx does (ADR-0044).
GRANT humanagi_robot_gateway TO humanagi_robot_link WITH INHERIT TRUE, SET FALSE;
GRANT humanagi_robot_link_rw TO humanagi_robot_link WITH INHERIT FALSE, SET TRUE;
ALTER ROLE humanagi_robot_link SET search_path = app, public;
ALTER ROLE humanagi_robot_link SET statement_timeout = '30s';
ALTER ROLE humanagi_robot_link SET idle_in_transaction_session_timeout = '60s';

SET LOCAL ROLE humanagi_owner;

GRANT USAGE ON SCHEMA app TO humanagi_robot_link, humanagi_robot_link_rw;
GRANT EXECUTE ON FUNCTION app.current_tenant() TO humanagi_robot_link_rw;
-- audit_append is SECURITY DEFINER; robot-link appends answers to commands as actor robot or system. -- audit-reviewed: F-08, robot answers are audited (ADR-0035 amendment)
GRANT EXECUTE ON FUNCTION app.audit_append(text, text, bigint, text, uuid, text, jsonb) TO humanagi_robot_link_rw; -- audit-reviewed: F-08, robot answers are audited (ADR-0035 amendment)

-- Presence: one row per robot, written only by robot-link (F-08 §8) ------------
CREATE TABLE app.robot_presence (
  tenant_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  site_id uuid,
  connected boolean NOT NULL DEFAULT false,
  online_until timestamptz,
  connected_at timestamptz,
  last_seen_at timestamptz,
  activity text CHECK (activity IS NULL OR activity ~ '^[a-z_]{1,32}$'),
  paused boolean NOT NULL DEFAULT false,
  run_id uuid,
  manual_run boolean NOT NULL DEFAULT false,
  mission_result text CHECK (mission_result IS NULL OR mission_result ~ '^[a-z_]{1,32}$'),
  error_id text CHECK (error_id IS NULL OR length(error_id) BETWEEN 1 AND 128),
  error_since timestamptz,
  battery_percent smallint CHECK (battery_percent IS NULL OR battery_percent BETWEEN 0 AND 100),
  link_type text CHECK (link_type IS NULL OR link_type IN ('wifi', 'cellular_4g', 'cellular_5g', 'ethernet')),
  signal_percent smallint CHECK (signal_percent IS NULL OR signal_percent BETWEEN 0 AND 100),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, robot_id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id)
);

CREATE INDEX robot_presence_site ON app.robot_presence (tenant_id, site_id);

CREATE TRIGGER robot_presence_touch_updated_at BEFORE UPDATE ON app.robot_presence
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

ALTER TABLE app.robot_presence ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.robot_presence FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.robot_presence
  FOR ALL TO humanagi_tenant_rw, humanagi_robot_link_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

-- api reads presence for the state read; robot-link writes it. No DELETE.
GRANT SELECT ON app.robot_presence TO humanagi_tenant_rw;
GRANT SELECT, INSERT, UPDATE ON app.robot_presence TO humanagi_robot_link_rw;

-- The certificate list with each robot's site (a recorded T2 relaxation) -------
-- app.robot_current_certificates() (F-07) plus the robot's site, so robot-link
-- addresses robot.state events to the right site without reading app.robots.
CREATE FUNCTION app.robot_link_certificates()
RETURNS TABLE (out_tenant_id uuid, out_robot_id uuid, out_site_id uuid,
  out_fingerprint_sha256 bytea, out_not_after timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  t record;
BEGIN
  FOR t IN SELECT x.id FROM app.tenants x WHERE x.status = 'active' ORDER BY x.id
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t.id::text, true);
    RETURN QUERY
      SELECT r.tenant_id, r.id, r.site_id, c.fingerprint_sha256, c.not_after
      FROM app.robots r
      JOIN app.robot_certificates c ON c.tenant_id = r.tenant_id AND c.id = r.current_certificate_id
      WHERE r.tenant_id = t.id AND r.retired_at IS NULL AND c.ended_at IS NULL;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
END
$$;
REVOKE EXECUTE ON FUNCTION app.robot_link_certificates() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.robot_link_certificates() TO humanagi_robot_link;

-- The start-up reset: every presence row in every tenant becomes disconnected,
-- because a starting robot-link holds no streams (F-08 §8).
CREATE FUNCTION app.robot_link_reset_presence()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  v_count integer := 0;
  v_rows integer;
  t record;
BEGIN
  FOR t IN SELECT x.id FROM app.tenants x ORDER BY x.id
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t.id::text, true);
    UPDATE app.robot_presence p SET connected = false, online_until = NULL
      WHERE p.tenant_id = t.id AND p.connected;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_count := v_count + v_rows;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
  RETURN v_count;
END
$$;
REVOKE EXECUTE ON FUNCTION app.robot_link_reset_presence() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.robot_link_reset_presence() TO humanagi_robot_link;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
