-- F-18a mission dispatch (docs/designs/F-18a-mission-dispatch.md §6, ADR-0062):
-- dispatched runs on app.mission_runs, deliveries and their file bytes, the
-- robots' map registries, and the Hello facts on presence.
--
-- Writes use table grants with row-level security (the author's decision,
-- 2027-01-01), as F-08's commands and F-12's ingest writes do: api inserts
-- dispatched runs, deliveries and file bytes; robot-link moves deliveries and
-- runs, inserts the dispatch command, and stores registries and Hello facts;
-- ingest reads offered file bytes. Only the two functions that visit every
-- tenant are SQL (recorded T2 relaxations, as app.robot_link_due_commands()).

-- migrate:up

SET LOCAL ROLE humanagi_owner;

-- Dispatched runs on mission_runs ------------------------------------------
-- The origin CHECK was created inline and unnamed; its generated name is looked
-- up by definition, never assumed.
DO $$
DECLARE
  v_name text;
BEGIN
  SELECT c.conname INTO v_name FROM pg_catalog.pg_constraint c
  WHERE c.conrelid = 'app.mission_runs'::regclass AND c.contype = 'c'
    AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%origin = ''robot''%';
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'the origin CHECK of app.mission_runs was not found';
  END IF;
  EXECUTE format('ALTER TABLE app.mission_runs DROP CONSTRAINT %I', v_name);
END
$$;

ALTER TABLE app.mission_runs
  ADD CONSTRAINT mission_runs_origin CHECK (origin IN ('robot', 'dispatch')),
  -- Null on rows F-18a did not dispatch: execution not observed. `planned` is
  -- reserved for F-18b's schedules.
  ADD COLUMN mission_status text
    CHECK (mission_status IN ('dispatched', 'running', 'paused', 'completed', 'aborted', 'failed')),
  ADD COLUMN mission_reason text CHECK (mission_reason ~ '^[a-z_]{1,48}$'),
  ADD COLUMN mission_ended_at timestamptz,
  ADD COLUMN route_version_id uuid,
  ADD COLUMN map_version_id uuid,
  ADD COLUMN thermal_range text CHECK (length(thermal_range) BETWEEN 1 AND 32),
  ADD COLUMN mission_sha256 bytea CHECK (octet_length(mission_sha256) = 32),
  ADD COLUMN sent jsonb CHECK (jsonb_typeof(sent) = 'object' AND octet_length(sent::text) <= 65536),
  ADD COLUMN dispatched_by uuid REFERENCES app.persons (id),
  ADD CONSTRAINT mission_runs_dispatch_status CHECK ((origin = 'dispatch') = (mission_status IS NOT NULL)),
  ADD CONSTRAINT mission_runs_mission_ended CHECK (
    (mission_ended_at IS NOT NULL) = (mission_status IN ('completed', 'aborted', 'failed'))),
  ADD CONSTRAINT mission_runs_dispatch_fields CHECK (
    origin <> 'dispatch' OR (route_version_id IS NOT NULL AND map_version_id IS NOT NULL
      AND mission_sha256 IS NOT NULL AND sent IS NOT NULL AND dispatched_by IS NOT NULL)),
  -- NOT VALID: the columns are new and null on every existing row, so there is
  -- nothing to validate, and the initial check would run under forced row
  -- security with no tenant set. New and updated rows are checked as usual.
  ADD CONSTRAINT mission_runs_route_version FOREIGN KEY (tenant_id, route_version_id)
    REFERENCES app.route_versions (tenant_id, id) NOT VALID,
  ADD CONSTRAINT mission_runs_map_version FOREIGN KEY (tenant_id, map_version_id)
    REFERENCES app.map_versions (tenant_id, id) NOT VALID;

-- One open dispatched run per robot. Rows from uploads (origin robot) are
-- outside it, so ingest's inserts never meet it.
CREATE UNIQUE INDEX mission_runs_dispatch_active ON app.mission_runs (tenant_id, robot_id)
  WHERE origin = 'dispatch' AND mission_status IN ('dispatched', 'running', 'paused');
CREATE INDEX mission_runs_site_created ON app.mission_runs (tenant_id, site_id, created_at DESC);

ALTER POLICY tenant_isolation ON app.mission_runs
  TO humanagi_ingest_rw, humanagi_tenant_rw, humanagi_owner, humanagi_robot_link_rw;
-- api inserts dispatched runs; robot-link moves their mission status.
GRANT INSERT ON app.mission_runs TO humanagi_tenant_rw;
GRANT SELECT, UPDATE ON app.mission_runs TO humanagi_robot_link_rw;

-- Retiring a robot ends its open dispatched run (F-12's trigger abandons the
-- data; this one ends the mission) and closes its open deliveries.
CREATE FUNCTION app.mission_runs_fail_on_retire() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  UPDATE app.mission_runs
  SET mission_status = 'failed', mission_reason = 'robot_retired', mission_ended_at = now()
  WHERE tenant_id = NEW.tenant_id AND robot_id = NEW.id AND origin = 'dispatch'
    AND mission_status IN ('dispatched', 'running', 'paused');
  UPDATE app.deliveries
  SET state = 'expired', reason = 'robot_retired', answered_at = now()
  WHERE tenant_id = NEW.tenant_id AND robot_id = NEW.id AND state = 'offered';
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app.mission_runs_fail_on_retire() FROM PUBLIC;

-- Deliveries -----------------------------------------------------------------
-- A run's signed offer of files and its lifetime (§5). Its own table: a
-- delivery has a deadline and states of its own, separate from a command's.
CREATE TABLE app.deliveries (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  run_id uuid NOT NULL,
  -- The dispatch request's idempotence key and the hash of its body.
  request_id uuid NOT NULL,
  request_body_hash bytea NOT NULL CHECK (octet_length(request_body_hash) = 32),
  state text NOT NULL DEFAULT 'offered' CHECK (state IN ('offered', 'written', 'rejected', 'expired')),
  reason text CHECK (reason ~ '^[a-z_]{1,48}$'),
  -- [{role, name, size, sha256 (hex)}], at most 4 (DeliveryManifest.files).
  files jsonb NOT NULL CHECK (jsonb_typeof(files) = 'array' AND jsonb_array_length(files) BETWEEN 1 AND 4),
  -- The encoded, signed DeliveryOffer sent to the robot as stored.
  offer bytea NOT NULL CHECK (octet_length(offer) BETWEEN 1 AND 4096),
  -- The dispatch command robot-link inserts on WRITTEN: its ID, request hash
  -- (raw commands' shape) and correlation ID, and the audit `requested` row it
  -- correlates to; and the run's dispatched audit row.
  command_id uuid NOT NULL,
  command_request_hash bytea NOT NULL CHECK (octet_length(command_request_hash) = 32),
  correlation_id text NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 64),
  requested_seq bigint NOT NULL,
  dispatched_seq bigint NOT NULL,
  dispatched_by uuid NOT NULL REFERENCES app.persons (id),
  deadline timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, request_id),
  UNIQUE (tenant_id, command_id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES app.mission_runs (tenant_id, id),
  CONSTRAINT deliveries_answered CHECK ((answered_at IS NULL) = (state = 'offered')),
  CONSTRAINT deliveries_reason CHECK ((reason IS NULL) = (state IN ('offered', 'written')))
);
CREATE INDEX deliveries_robot_state ON app.deliveries (tenant_id, robot_id, state);
CREATE INDEX deliveries_run ON app.deliveries (tenant_id, run_id);
-- The sweep reads open deliveries only; they close within minutes.
CREATE INDEX deliveries_offered ON app.deliveries (deadline) WHERE state = 'offered';

CREATE TRIGGER mission_runs_fail_on_robot_retire AFTER UPDATE OF retired_at ON app.robots
  FOR EACH ROW WHEN (OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL)
  EXECUTE FUNCTION app.mission_runs_fail_on_retire();

-- The bytes of delivered files, once per SHA-256 (§3). At most 4 MiB a file.
CREATE TABLE app.delivery_files (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 4194304),
  bytes bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, sha256),
  CONSTRAINT delivery_files_size CHECK (octet_length(bytes) = size)
);

-- The robot's last reported map registry (Envelope field 18).
CREATE TABLE app.robot_map_registries (
  tenant_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  -- [{mapId, pcdFile, pcdDir}], at most 64.
  entries jsonb NOT NULL CHECK (jsonb_typeof(entries) = 'array' AND jsonb_array_length(entries) <= 64),
  truncated boolean NOT NULL DEFAULT false,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, robot_id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id)
);

-- The Hello facts F-18a reads (Hello fields 7 and 8).
ALTER TABLE app.robot_presence
  ADD COLUMN features text[] NOT NULL DEFAULT '{}' CHECK (cardinality(features) <= 16),
  ADD COLUMN signing_key_ids text[] NOT NULL DEFAULT '{}' CHECK (cardinality(signing_key_ids) <= 2);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['deliveries', 'delivery_files', 'robot_map_registries'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON app.%I FOR ALL '
      'TO humanagi_tenant_rw, humanagi_robot_link_rw, humanagi_ingest_rw, humanagi_owner '
      'USING (tenant_id = (SELECT app.current_tenant())) '
      'WITH CHECK (tenant_id = (SELECT app.current_tenant()))', t);
  END LOOP;
END
$$;

-- api dispatches: it inserts deliveries and file bytes, and reads registries
-- (the catalog-driven tenancy tests read every tenant table). robot-link moves
-- deliveries, stores registries and inserts the dispatch command. ingest reads
-- offered files. No DELETE except the cleanup function: deliveries are history.
GRANT SELECT, INSERT ON app.deliveries, app.delivery_files TO humanagi_tenant_rw;
GRANT SELECT ON app.robot_map_registries TO humanagi_tenant_rw;
GRANT SELECT, UPDATE ON app.deliveries TO humanagi_robot_link_rw;
GRANT SELECT ON app.delivery_files TO humanagi_robot_link_rw;
GRANT SELECT, INSERT, UPDATE ON app.robot_map_registries TO humanagi_robot_link_rw;
GRANT INSERT ON app.commands TO humanagi_robot_link_rw;
GRANT SELECT ON app.deliveries, app.delivery_files TO humanagi_ingest_rw;

-- Open deliveries across tenants, for robot-link's sweep (a recorded T2
-- relaxation, as app.robot_link_due_commands()). Bounded by construction: a
-- delivery leaves `offered` when the robot answers or at its deadline.
CREATE FUNCTION app.robot_link_due_deliveries()
RETURNS TABLE (out_tenant_id uuid, out_robot_id uuid, out_id uuid, out_run_id uuid,
               out_deadline timestamptz)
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
      SELECT d.tenant_id, d.robot_id, d.id, d.run_id, d.deadline
      FROM app.deliveries d
      WHERE d.tenant_id = t.id AND d.state = 'offered'
      ORDER BY d.created_at;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
END
$$;
REVOKE EXECUTE ON FUNCTION app.robot_link_due_deliveries() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.robot_link_due_deliveries() TO humanagi_robot_link;

-- Deletes file bytes that no delivery of the last 30 days names, and that were
-- stored more than a day ago (so a file a dispatch is about to name is never
-- taken). Visits every tenant; robot-link runs it nightly. Returns the count.
CREATE FUNCTION app.robot_link_delivery_files_gc()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  v_total integer := 0;
  v_count integer;
  t record;
BEGIN
  FOR t IN SELECT x.id FROM app.tenants x ORDER BY x.id
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t.id::text, true);
    DELETE FROM app.delivery_files f
    WHERE f.tenant_id = t.id AND f.created_at < now() - interval '1 day'
      AND NOT EXISTS (
        SELECT 1 FROM app.deliveries d
        WHERE d.tenant_id = t.id AND d.created_at > now() - interval '30 days'
          AND d.files @> jsonb_build_array(jsonb_build_object('sha256', encode(f.sha256, 'hex'))));
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_total := v_total + v_count;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
  RETURN v_total;
END
$$;
REVOKE EXECUTE ON FUNCTION app.robot_link_delivery_files_gc() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.robot_link_delivery_files_gc() TO humanagi_robot_link;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
