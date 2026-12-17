-- Robot registration and certificates (F-07, Technical Plan §2; design
-- docs/designs/F-07-robot-registration.md; ADR-0027 amendment, ADR-0042).
-- The robot model catalogue, robots, their certificates (every one ever
-- issued, with when and why it ended) and enrollment tokens; and the one
-- cross-tenant read, app.robot_current_certificates(), for the role that
-- robot-link (F-08) and ingest (F-12) will log in with. The T2 relaxation and
-- the catalogue exception are recorded in the ADR-0037 note.
-- migrate:up

-- As postgres: the role belongs to the cluster, so this tolerates one that
-- already exists (as 20261218100000_console_provisioning.sql does).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'humanagi_robot_gateway') THEN
    CREATE ROLE humanagi_robot_gateway NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
  END IF;
END
$$;
ALTER ROLE humanagi_robot_gateway SET search_path = app, public;
ALTER ROLE humanagi_robot_gateway SET statement_timeout = '30s';

SET LOCAL ROLE humanagi_owner;

GRANT USAGE ON SCHEMA app TO humanagi_robot_gateway;

-- The robot model catalogue (platform table: no tenant_id, no RLS) -------------
-- Physical values stay null until the real robot specs (input 4) arrive; a
-- later migration fills them and sets specs_status to 'confirmed'.
CREATE TABLE app.robot_models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 16),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  footprint_m numeric[] CHECK (footprint_m IS NULL OR cardinality(footprint_m) = 2),
  max_speed_mps numeric,
  step_height_m numeric,
  energy_profile jsonb,
  specs_status text NOT NULL DEFAULT 'to_confirm' CHECK (specs_status IN ('to_confirm', 'confirmed')),
  CONSTRAINT robot_models_confirmed_complete CHECK (
    specs_status = 'to_confirm'
    OR (footprint_m IS NOT NULL AND max_speed_mps IS NOT NULL
        AND step_height_m IS NOT NULL AND energy_profile IS NOT NULL))
);

INSERT INTO app.robot_models (code, name) VALUES
  ('GO2-W', 'Unitree Go2-W'),
  ('A2-W', 'Unitree A2-W'),
  ('G1', 'Unitree G1');

-- Tenant tables ---------------------------------------------------------------

-- A robot. site_id is null exactly when the robot is retired: retiring clears
-- it and keeps the site's name, so the site key stays RESTRICT and a retired
-- robot never blocks deleting its site (deleting a site with an active robot
-- raises 23503, answered as site-in-use).
CREATE TABLE app.robots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  model_id uuid NOT NULL REFERENCES app.robot_models (id),
  hardware_serial text NOT NULL CHECK (length(hardware_serial) BETWEEN 1 AND 128),
  hardware_serial_key text NOT NULL
    GENERATED ALWAYS AS (upper(regexp_replace(hardware_serial, '\s', '', 'g'))) STORED,
  role text NOT NULL CHECK (role IN ('inspection', 'guide')),
  legacy_name text CHECK (legacy_name IS NULL OR length(legacy_name) BETWEEN 1 AND 64),
  current_certificate_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL REFERENCES app.persons (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  retired_by uuid REFERENCES app.persons (id),
  site_name_at_retire text,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT robots_site_unless_retired CHECK ((site_id IS NULL) = (retired_at IS NOT NULL)),
  CONSTRAINT robots_retired_without_certificate CHECK (retired_at IS NULL OR current_certificate_id IS NULL)
);

CREATE UNIQUE INDEX robots_serial_active_key ON app.robots (tenant_id, hardware_serial_key)
  WHERE retired_at IS NULL;
CREATE UNIQUE INDEX robots_name_active_key ON app.robots (tenant_id, lower(name))
  WHERE retired_at IS NULL;
CREATE INDEX robots_site ON app.robots (tenant_id, site_id, name);

-- Every certificate ever issued to a robot; the revocation history. A robot's
-- current certificate is the one robots.current_certificate_id points at.
CREATE TABLE app.robot_certificates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  robot_id uuid NOT NULL,
  serial_hex text NOT NULL CHECK (serial_hex ~ '^[0-9a-f]{32}$'),
  fingerprint_sha256 bytea NOT NULL UNIQUE CHECK (length(fingerprint_sha256) = 32),
  public_key_sha256 bytea NOT NULL CHECK (length(public_key_sha256) = 32),
  not_before timestamptz NOT NULL,
  not_after timestamptz NOT NULL,
  issuer_key_id text NOT NULL CHECK (issuer_key_id ~ '^[0-9a-f]+$'),
  certificate_pem text NOT NULL,
  token_id uuid NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('superseded', 'revoked', 'retired')),
  ended_by uuid REFERENCES app.persons (id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id),
  CONSTRAINT robot_certificates_ended CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);

CREATE INDEX robot_certificates_robot ON app.robot_certificates (tenant_id, robot_id, issued_at DESC);

-- One-time enrollment tokens. Open: used_at, cancelled_at null and expires_at
-- in the future. Only the secret's SHA-256 is stored (ADR-0027 amendment).
CREATE TABLE app.robot_enrollment_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  robot_id uuid NOT NULL,
  secret_sha256 bytea NOT NULL CHECK (length(secret_sha256) = 32),
  issued_by uuid NOT NULL REFERENCES app.persons (id),
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES app.persons (id),
  used_at timestamptz,
  bound_public_key_sha256 bytea CHECK (length(bound_public_key_sha256) = 32),
  certificate_id uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id),
  CONSTRAINT robot_enrollment_tokens_used CHECK (
    (used_at IS NULL) = (bound_public_key_sha256 IS NULL)
    AND (used_at IS NULL) = (certificate_id IS NULL)),
  CONSTRAINT robot_enrollment_tokens_cancelled CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL))
);

-- One unused, uncancelled token per robot (expired or not); issuing a new one
-- cancels the previous one in the same transaction.
CREATE UNIQUE INDEX robot_enrollment_tokens_one_unused
  ON app.robot_enrollment_tokens (tenant_id, robot_id)
  WHERE used_at IS NULL AND cancelled_at IS NULL;

-- The circular references, added once all three tables exist. Deferred: a new
-- certificate and the robot's pointer to it are written in one transaction.
ALTER TABLE app.robots ADD CONSTRAINT robots_current_certificate
  FOREIGN KEY (tenant_id, current_certificate_id) REFERENCES app.robot_certificates (tenant_id, id)
  DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE app.robot_certificates ADD CONSTRAINT robot_certificates_token
  FOREIGN KEY (tenant_id, token_id) REFERENCES app.robot_enrollment_tokens (tenant_id, id)
  DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE app.robot_enrollment_tokens ADD CONSTRAINT robot_enrollment_tokens_certificate
  FOREIGN KEY (tenant_id, certificate_id) REFERENCES app.robot_certificates (tenant_id, id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TRIGGER robots_touch_updated_at BEFORE UPDATE ON app.robots
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- Row-level security: forced, so it binds the owner too.
ALTER TABLE app.robots ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.robots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.robots FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

ALTER TABLE app.robot_certificates ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.robot_certificates FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.robot_certificates FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

ALTER TABLE app.robot_enrollment_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.robot_enrollment_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.robot_enrollment_tokens FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

-- No DELETE: robots, certificates and tokens are history (retire and end
-- replace deletion).
GRANT SELECT ON app.robot_models TO humanagi_tenant_rw;
GRANT SELECT, INSERT, UPDATE ON app.robots, app.robot_certificates, app.robot_enrollment_tokens
  TO humanagi_tenant_rw;

-- The current certificates, across tenants (a recorded T2 relaxation) ---------
-- Every robot that is not retired and has a current certificate, in every
-- active tenant. The tenant tables force row-level security for the owner too,
-- so the tenant context is set per tenant and restored afterwards, as
-- app.prov_tenants() does.
CREATE FUNCTION app.robot_current_certificates()
RETURNS TABLE (out_tenant_id uuid, out_robot_id uuid, out_fingerprint_sha256 bytea,
  out_not_after timestamptz)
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
      SELECT r.tenant_id, r.id, c.fingerprint_sha256, c.not_after
      FROM app.robots r
      JOIN app.robot_certificates c ON c.tenant_id = r.tenant_id AND c.id = r.current_certificate_id
      WHERE r.tenant_id = t.id AND r.retired_at IS NULL AND c.ended_at IS NULL;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
END
$$;
REVOKE EXECUTE ON FUNCTION app.robot_current_certificates() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.robot_current_certificates() TO humanagi_robot_gateway;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
