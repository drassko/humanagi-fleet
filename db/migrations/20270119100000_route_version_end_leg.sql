-- F-17b route editing, phase P2 (docs/designs/F-17b-route-editing.md, plan item 13).
--   columns       route_versions.end_locked and end_via: the lock and via-points of the leg into
--                 the end dock (TP §2). The stops' own locks and via-points live in the existing
--                 `stops` jsonb. Existing versions read as unlocked with no via-points. The table
--                 stays insert-only; no grant changes.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

ALTER TABLE app.route_versions
  ADD COLUMN end_locked boolean NOT NULL DEFAULT false,
  ADD COLUMN end_via jsonb NOT NULL DEFAULT '[]'
    CONSTRAINT route_versions_end_via_array CHECK (jsonb_typeof(end_via) = 'array');

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
