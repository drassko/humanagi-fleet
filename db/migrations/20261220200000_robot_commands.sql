-- Robot commands (F-08, build phase 3; design docs/designs/F-08-robot-link.md
-- §4, §7; ADR-0035 amendment). api writes a command, its audit `requested`
-- row and a wake-up in one transaction; robot-link delivers it and writes each
-- robot answer as a state move with an audit row. The audit stage list widens
-- with the robot answers: accepted, rejected, completed and expired.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

CREATE TABLE app.commands (
  tenant_id uuid NOT NULL,
  -- The command ID the client supplies (rule 4).
  id uuid NOT NULL,
  robot_id uuid NOT NULL,
  verb text NOT NULL CHECK (verb IN ('dispatch', 'pause', 'resume', 'skip_poi', 'end_mission',
    'stop_request', 'reset')),
  -- The serialized v1 Command, so a re-offer sends exactly the same bytes.
  payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 4096),
  revision text NOT NULL DEFAULT '' CHECK (length(revision) <= 128),
  issued_at timestamptz NOT NULL,
  ttl_ms integer NOT NULL CHECK (ttl_ms BETWEEN 1 AND 60000),
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'accepted', 'rejected', 'completed', 'expired')),
  reject_reason text CHECK (reject_reason IS NULL OR reject_reason ~ '^[a-z_]{1,32}$'),
  mission_result text CHECK (mission_result IS NULL OR mission_result ~ '^[a-z_]{1,32}$'),
  -- The audit `requested` row the robot's answers are correlated to.
  requested_seq bigint NOT NULL,
  -- SHA-256 of the canonical request, for idempotent repeats.
  request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
  issued_by uuid NOT NULL REFERENCES app.persons (id),
  correlation_id text NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id),
  CHECK (expires_at > issued_at)
);

CREATE INDEX commands_robot ON app.commands (tenant_id, robot_id, created_at DESC);
-- The sweep reads queued commands only; they expire within seconds.
CREATE INDEX commands_queued ON app.commands (expires_at) WHERE state = 'queued';

ALTER TABLE app.commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.commands FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.commands
  FOR ALL TO humanagi_tenant_rw, humanagi_robot_link_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

-- api queues and reads; robot-link reads and moves the state. No DELETE: commands are history.
GRANT SELECT, INSERT ON app.commands TO humanagi_tenant_rw;
GRANT SELECT, UPDATE ON app.commands TO humanagi_robot_link_rw;

-- Queued commands across tenants, for robot-link's sweep (a recorded T2
-- relaxation, as robot_link_certificates). Bounded by construction: a command
-- leaves `queued` when the robot answers or 5 s after it expires.
CREATE FUNCTION app.robot_link_due_commands()
RETURNS TABLE (out_tenant_id uuid, out_robot_id uuid, out_id uuid, out_expires_at timestamptz)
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
      SELECT c.tenant_id, c.robot_id, c.id, c.expires_at
      FROM app.commands c
      WHERE c.tenant_id = t.id AND c.state = 'queued'
      ORDER BY c.created_at;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
END
$$;
REVOKE EXECUTE ON FUNCTION app.robot_link_due_commands() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.robot_link_due_commands() TO humanagi_robot_link;

-- The audit stage widening (ADR-0035 amendment). Rows already written keep
-- their stages; the new stages are closing stages of a `requested` row, so the
-- correlation CHECK covers them. The correlation CHECKs were created unnamed;
-- their generated names are looked up by definition, never assumed.
DO $$ -- audit-reviewed: F-08 widens the stage list with the robot answers (ADR-0035 amendment)
DECLARE
  v_table regclass;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['app.audit_events'::regclass, 'app.platform_audit_events'::regclass] -- audit-reviewed: F-08 widens both chains alike
  LOOP
    SELECT c.conname INTO v_name FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = v_table AND c.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(correlates_seq IS NOT NULL)%';
    IF v_name IS NULL THEN
      RAISE EXCEPTION 'the correlation CHECK of % was not found', v_table;
    END IF;
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', v_table, v_name);
  END LOOP;
END
$$;

ALTER TABLE app.audit_events DROP CONSTRAINT audit_events_stage_check; -- audit-reviewed: F-08 widens the stage list
ALTER TABLE app.audit_events ADD CONSTRAINT audit_events_stage_check -- audit-reviewed: F-08 widens the stage list
  CHECK (stage IN ('done', 'requested', 'succeeded', 'failed', 'accepted', 'rejected', 'completed', 'expired'));
ALTER TABLE app.audit_events ADD CONSTRAINT audit_events_outcome_correlates -- audit-reviewed: F-08 robot answers are outcomes
  CHECK ((stage IN ('succeeded', 'failed', 'accepted', 'rejected', 'completed', 'expired'))
    = (correlates_seq IS NOT NULL));

ALTER TABLE app.platform_audit_events DROP CONSTRAINT platform_audit_events_stage_check; -- audit-reviewed: F-08 widens the stage list
ALTER TABLE app.platform_audit_events ADD CONSTRAINT platform_audit_events_stage_check -- audit-reviewed: F-08 widens the stage list
  CHECK (stage IN ('done', 'requested', 'succeeded', 'failed', 'accepted', 'rejected', 'completed', 'expired'));
ALTER TABLE app.platform_audit_events ADD CONSTRAINT platform_audit_events_outcome_correlates -- audit-reviewed: F-08 robot answers are outcomes
  CHECK ((stage IN ('succeeded', 'failed', 'accepted', 'rejected', 'completed', 'expired'))
    = (correlates_seq IS NOT NULL));

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
