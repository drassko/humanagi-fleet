-- Robot state changes (F-45; design docs/designs/F-45-state-change-recording.md,
-- ADR-0052): an append-only record of each robot's state, one full-state row per
-- change, written by robot-link after each recordable presence write and read,
-- later, by F-14b's status timeline. A row with gap_before = true follows a span
-- robot-link did not record (after its start, or after a failed write).
--
-- Like app.telemetry_samples, this hypertable is not compressed (spike A, F-08:
-- TimescaleDB 2.32 refuses compression on a table with row-level security) and
-- has no retention job: rows are kept 90 days, and app.robot_link_prune_telemetry()
-- now drops old chunks of both tables (ADR-0052).
-- migrate:up

SET LOCAL ROLE humanagi_owner;

CREATE TABLE app.robot_state_changes (
  tenant_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  -- When the row was written (one clock: the database's, at insert).
  time timestamptz NOT NULL DEFAULT clock_timestamp(),
  connected boolean NOT NULL,
  site_id uuid,
  activity text CHECK (activity IS NULL OR activity ~ '^[a-z_]{1,32}$'),
  maintenance_reason text
    CHECK (maintenance_reason IS NULL OR octet_length(maintenance_reason) <= 256),
  paused boolean NOT NULL,
  error_id text CHECK (error_id IS NULL OR length(error_id) BETWEEN 1 AND 128),
  error_reason text CHECK (error_reason IS NULL OR error_reason ~ '^[a-z_]{1,32}$'),
  error_message text CHECK (error_message IS NULL OR octet_length(error_message) <= 512),
  error_reset_required boolean,
  run_id uuid,
  mission_name text CHECK (mission_name IS NULL OR octet_length(mission_name) <= 128),
  manual_run boolean NOT NULL,
  mission_result text CHECK (mission_result IS NULL OR mission_result ~ '^[a-z_]{1,32}$'),
  progress_reached integer,
  progress_total integer,
  -- The recorded names that differ from robot-link's last recorded state; every
  -- name on a gap row.
  changed text[] NOT NULL,
  gap_before boolean NOT NULL DEFAULT false,
  CONSTRAINT robot_state_changes_progress CHECK (
    (progress_reached IS NULL AND progress_total IS NULL)
    OR (progress_total >= 0 AND progress_reached BETWEEN 0 AND progress_total)),
  CHECK (changed <@ ARRAY['connected', 'site', 'activity', 'maintenance', 'paused', 'error',
    'run', 'mission_result', 'progress']::text[]),
  CHECK (cardinality(changed) > 0),
  UNIQUE (tenant_id, robot_id, time),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id)
);

-- 1-day chunks (CLAUDE.md §15). The unique index serves F-14b's reads per robot.
SELECT public.create_hypertable('app.robot_state_changes', by_range('time', INTERVAL '1 day'));

ALTER TABLE app.robot_state_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.robot_state_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.robot_state_changes
  FOR ALL TO humanagi_tenant_rw, humanagi_robot_link_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

-- Insert-only, as app.telemetry_samples: robot-link inserts and never reads;
-- api (F-14b) reads. Nothing updates or deletes a row; old chunks are dropped
-- whole by the prune function.
GRANT SELECT ON app.robot_state_changes TO humanagi_tenant_rw;
GRANT INSERT ON app.robot_state_changes TO humanagi_robot_link_rw;

CREATE TRIGGER robot_state_changes_append_only BEFORE UPDATE OR DELETE
  ON app.robot_state_changes FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();

-- Retention: drops chunks older than 90 days of both tables, in every tenant at
-- once. CREATE OR REPLACE keeps the owner and grants but resets the attributes it
-- doesn't name, so every one is restated.
CREATE OR REPLACE FUNCTION app.robot_link_prune_telemetry()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_samples integer;
  v_changes integer;
BEGIN
  SELECT count(*)::integer INTO v_samples
  FROM public.drop_chunks('app.telemetry_samples', older_than => INTERVAL '90 days');
  SELECT count(*)::integer INTO v_changes
  FROM public.drop_chunks('app.robot_state_changes', older_than => INTERVAL '90 days');
  RETURN v_samples + v_changes;
END
$$;
COMMENT ON FUNCTION app.robot_link_prune_telemetry() IS
  'Drops chunks older than 90 days of app.telemetry_samples and app.robot_state_changes (ADR-0052). Returns the number dropped.';

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
