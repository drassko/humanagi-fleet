-- Robot events (F-46; design docs/designs/F-46-robot-event-recording.md, a note
-- on ADR-0052): an append-only record of the Event messages robots send, one row
-- per event, written by robot-link and read, later, by F-14b. A row is dated by
-- when the event happened (receive time minus the robot's age; receive time for
-- a previous-boot event, which is marked). A row with gap_before = true follows
-- a span in which events may be missing (after robot-link's start, a failed
-- write, or an event dropped for an invalid event_id).
--
-- Like app.telemetry_samples and app.robot_state_changes, this hypertable is not
-- compressed (spike A, F-08: TimescaleDB refuses compression on a table with
-- row-level security) and has no retention job: rows are kept 90 days, and
-- app.robot_link_prune_telemetry() now drops old chunks of three tables.
-- robot-link may read this table: the insert looks for a copy of the event first
-- and returns whether it wrote a row.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

CREATE TABLE app.robot_events (
  tenant_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  -- When the event happened: received_at minus the robot's age, or received_at
  -- for a previous-boot event (its real time is unknown and earlier).
  time timestamptz NOT NULL,
  -- robot-link's clock when it read the Envelope.
  received_at timestamptz NOT NULL,
  -- The Envelope's seq: the order of arrival on its connection.
  received_seq bigint NOT NULL CHECK (received_seq >= 0),
  from_previous_boot boolean NOT NULL,
  -- The robot's site when robot-link received the event; no foreign key, as for
  -- samples and state changes.
  site_id uuid,
  event_id text NOT NULL CHECK (octet_length(event_id) BETWEEN 1 AND 64),
  -- The event type's name without its prefix, in lower case; 'unrecognized' for
  -- a type robot-link does not know.
  type text NOT NULL CHECK (type ~ '^[a-z_]{1,32}$'),
  -- robot-link writes empty text as null; the checks reject an empty string.
  run_id text CHECK (run_id IS NULL OR octet_length(run_id) BETWEEN 1 AND 64),
  node_id integer,
  node_name text CHECK (node_name IS NULL OR octet_length(node_name) BETWEEN 1 AND 256),
  capture_id text CHECK (capture_id IS NULL OR octet_length(capture_id) BETWEEN 1 AND 64),
  reason text CHECK (reason IS NULL OR octet_length(reason) BETWEEN 1 AND 256),
  gap_before boolean NOT NULL DEFAULT false,
  CHECK (time <= received_at),
  CHECK (NOT from_previous_boot OR time = received_at),
  -- No unique key: TimescaleDB requires the time column in one, and a copy's
  -- time can differ from the original's (the copy lookup is in the insert).
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id)
);

-- 1-day chunks (CLAUDE.md §15).
SELECT public.create_hypertable('app.robot_events', by_range('time', INTERVAL '1 day'));

-- Reads per robot (F-14b), and the copy lookup.
CREATE INDEX robot_events_robot_time ON app.robot_events (tenant_id, robot_id, time);
CREATE INDEX robot_events_robot_event ON app.robot_events (tenant_id, robot_id, event_id);

ALTER TABLE app.robot_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.robot_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.robot_events
  FOR ALL TO humanagi_tenant_rw, humanagi_robot_link_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

-- robot-link inserts, and reads for the copy lookup and the insert's RETURNING;
-- api (F-14b) reads. Nothing updates or deletes a row; old chunks are dropped
-- whole by the prune function.
GRANT SELECT ON app.robot_events TO humanagi_tenant_rw;
GRANT INSERT, SELECT ON app.robot_events TO humanagi_robot_link_rw;

-- The shared append-only function, named for its first table, as F-45 uses it.
CREATE TRIGGER robot_events_append_only BEFORE UPDATE OR DELETE
  ON app.robot_events FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();

-- Retention: drops chunks older than 90 days of the three tables, in every
-- tenant at once. CREATE OR REPLACE keeps the owner and grants but resets the
-- attributes it doesn't name, so every one is restated.
CREATE OR REPLACE FUNCTION app.robot_link_prune_telemetry()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_samples integer;
  v_changes integer;
  v_events integer;
BEGIN
  SELECT count(*)::integer INTO v_samples
  FROM public.drop_chunks('app.telemetry_samples', older_than => INTERVAL '90 days');
  SELECT count(*)::integer INTO v_changes
  FROM public.drop_chunks('app.robot_state_changes', older_than => INTERVAL '90 days');
  SELECT count(*)::integer INTO v_events
  FROM public.drop_chunks('app.robot_events', older_than => INTERVAL '90 days');
  RETURN v_samples + v_changes + v_events;
END
$$;
COMMENT ON FUNCTION app.robot_link_prune_telemetry() IS
  'Drops chunks older than 90 days of app.telemetry_samples, app.robot_state_changes and app.robot_events (ADR-0052). Returns the number dropped.';

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
