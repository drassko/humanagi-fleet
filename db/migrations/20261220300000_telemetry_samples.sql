-- Robot telemetry (F-08, build phase 4; design docs/designs/F-08-robot-link.md
-- §4, §9): one row per robot per second, written by robot-link's sampler, read
-- by api's state read (the latest pose) and, later, by replay (F-10).
--
-- Spike A (build notes, phase 1) found that TimescaleDB 2.32 refuses
-- compression on a table with row-level security, and that its background jobs
-- need a LOGIN owner. So this hypertable has no compression and no retention
-- job: rows are kept 90 days, and app.robot_link_prune_telemetry() drops older
-- chunks when robot-link calls it (at start-up and every 24 h) until F-20's
-- worker takes it over. At 200 robots that is about 270 GB (recorded for F-29).
-- migrate:up

SET LOCAL ROLE humanagi_owner;

CREATE TABLE app.telemetry_samples (
  tenant_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  -- The sample time: when the robot took the pose (receive time minus age_ms).
  time timestamptz NOT NULL,
  frame text NOT NULL CHECK (frame IN ('map', 'geo', 'unknown')),
  x_m real,
  y_m real,
  heading_rad real,
  map_version bigint CHECK (map_version IS NULL OR map_version BETWEEN 0 AND 4294967295),
  confidence real CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  latitude_deg double precision CHECK (latitude_deg IS NULL OR latitude_deg BETWEEN -90 AND 90),
  longitude_deg double precision
    CHECK (longitude_deg IS NULL OR longitude_deg BETWEEN -180 AND 180),
  accuracy_m real CHECK (accuracy_m IS NULL OR accuracy_m >= 0),
  battery_percent smallint CHECK (battery_percent IS NULL OR battery_percent BETWEEN 0 AND 100),
  activity text CHECK (activity IS NULL OR activity ~ '^[a-z_]{1,32}$'),
  link_type text
    CHECK (link_type IS NULL OR link_type IN ('wifi', 'cellular_4g', 'cellular_5g', 'ethernet')),
  signal_percent smallint CHECK (signal_percent IS NULL OR signal_percent BETWEEN 0 AND 100),
  -- A map pose has its coordinates; a geographic pose has its own; unknown has none.
  CHECK ((frame = 'map') = (x_m IS NOT NULL AND y_m IS NOT NULL)),
  CHECK ((frame = 'geo') = (latitude_deg IS NOT NULL AND longitude_deg IS NOT NULL)),
  UNIQUE (tenant_id, robot_id, time),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id)
);

-- 1-day chunks (CLAUDE.md §15). The unique index serves the state read's
-- latest sample per robot and replay by robot and time.
SELECT public.create_hypertable('app.telemetry_samples', by_range('time', INTERVAL '1 day'));

ALTER TABLE app.telemetry_samples ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.telemetry_samples FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.telemetry_samples
  FOR ALL TO humanagi_tenant_rw, humanagi_robot_link_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

-- Insert-only: api reads, robot-link inserts. Nothing updates or deletes a
-- sample; old chunks are dropped whole by the prune function.
GRANT SELECT ON app.telemetry_samples TO humanagi_tenant_rw;
GRANT INSERT ON app.telemetry_samples TO humanagi_robot_link_rw;

-- Retention: drops chunks older than 90 days, in every tenant at once (a chunk
-- holds every tenant's rows for its day). Returns the number of chunks dropped.
CREATE FUNCTION app.robot_link_prune_telemetry()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  SELECT count(*)::integer INTO v_count
  FROM public.drop_chunks('app.telemetry_samples', older_than => INTERVAL '90 days');
  RETURN v_count;
END
$$;
REVOKE EXECUTE ON FUNCTION app.robot_link_prune_telemetry() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.robot_link_prune_telemetry() TO humanagi_robot_link;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
