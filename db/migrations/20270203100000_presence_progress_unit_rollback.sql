-- F-18b, 2027-01-02 drift report: drops robot_presence_progress_unit (added by
-- 20270202100000_poi_progress.sql). With it, a robot-link rolled back past F-18b
-- could not write presence (it writes the counts without the unit, or clears them
-- and leaves the unit), and F-08's rollback runbook failed. Presence is current
-- state, not history: readers use the unit only where the counts are present and
-- read a missing unit as 'waypoint' (services/api/src/robots/store.ts), and
-- robot-link writes the unit with every count. The history table keeps its
-- one-way check, which an older robot-link's inserts satisfy.

-- migrate:up

SET LOCAL ROLE humanagi_owner;

ALTER TABLE app.robot_presence DROP CONSTRAINT robot_presence_progress_unit;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
