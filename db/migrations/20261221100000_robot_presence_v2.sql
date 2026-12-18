-- Presence v2 (F-10, design docs/designs/F-10-fleet-dashboard.md, Technical
-- Plan §2; amends F-08 §8). app.robot_presence gains the fields the fleet
-- screens need: the verbs the robot supports (from Hello, with their declared
-- effects) and allows now, the latched error's reason and message, the
-- maintenance reason, charging, the run's mission name and waypoint progress,
-- and the time of the last snapshot-driven change. Every column is nullable:
-- null means "not reported since F-10 was deployed", which the console treats
-- as unknown. Nothing is back-filled; robot-link restarts with the deploy and
-- every robot's first Hello and snapshot fill the columns.
--
-- The index serves the latest command per verb (the fleet and state reads).
-- No grant changes: F-08's table grants cover the new columns.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

ALTER TABLE app.robot_presence
  ADD COLUMN supported_commands jsonb
    CHECK (supported_commands IS NULL OR (jsonb_typeof(supported_commands) = 'array'
      AND jsonb_array_length(supported_commands) <= 32)),
  ADD COLUMN allowed_commands text[]
    CHECK (allowed_commands IS NULL OR (cardinality(allowed_commands) <= 7
      AND array_to_string(allowed_commands, ',') ~ '^([a-z_]{1,32}(,[a-z_]{1,32})*)?$')),
  ADD COLUMN error_reason text CHECK (error_reason IS NULL OR error_reason ~ '^[a-z_]{1,32}$'),
  ADD COLUMN error_message text CHECK (error_message IS NULL OR octet_length(error_message) <= 512),
  ADD COLUMN error_reset_required boolean,
  ADD COLUMN maintenance_reason text
    CHECK (maintenance_reason IS NULL OR octet_length(maintenance_reason) <= 256),
  ADD COLUMN charging boolean,
  ADD COLUMN mission_name text CHECK (mission_name IS NULL OR octet_length(mission_name) <= 128),
  ADD COLUMN progress_reached integer,
  ADD COLUMN progress_total integer,
  ADD COLUMN state_changed_at timestamptz,
  ADD CONSTRAINT robot_presence_progress CHECK (
    (progress_reached IS NULL AND progress_total IS NULL)
    OR (progress_total >= 0 AND progress_reached BETWEEN 0 AND progress_total));

CREATE INDEX commands_robot_verb ON app.commands (tenant_id, robot_id, verb, created_at DESC);

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
