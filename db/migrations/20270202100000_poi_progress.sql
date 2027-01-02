-- F-18b POI progress (docs/designs/F-18b-poi-progress.md §6, §7; ADR-0063):
-- the agent kind on presence and on dispatched runs (rule 7 of the fold), and
-- the progress unit on presence and state changes (the counter fix).
--
-- Presence uses FORCE ROW LEVEL SECURITY with a policy that binds the owner to
-- the tenant setting, so its backfill runs once per tenant. State changes are
-- append-only (their trigger refuses updates): old rows keep a NULL unit, read
-- as 'waypoint', and their check is one-way. No grant changes: the grants on
-- these tables are table-level already.

-- migrate:up

SET LOCAL ROLE humanagi_owner;

ALTER TABLE app.robot_presence
  ADD COLUMN agent_kind text CHECK (agent_kind IN ('v1_agent', 'shim', 'simulator')),
  ADD COLUMN progress_unit text CHECK (progress_unit IN ('waypoint', 'step'));

ALTER TABLE app.mission_runs
  ADD COLUMN agent_kind text CHECK (agent_kind IN ('v1_agent', 'shim', 'simulator')),
  ADD CONSTRAINT mission_runs_agent_kind_dispatch CHECK (origin = 'dispatch' OR agent_kind IS NULL);

ALTER TABLE app.robot_state_changes
  ADD COLUMN progress_unit text CHECK (progress_unit IN ('waypoint', 'step')),
  ADD CONSTRAINT robot_state_changes_progress_unit CHECK (progress_unit IS NULL OR progress_total IS NOT NULL);

-- Presence rows with progress say 'waypoint', tenant by tenant.
DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT id FROM app.tenants ORDER BY 1
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
    UPDATE app.robot_presence SET progress_unit = 'waypoint'
    WHERE tenant_id = t AND progress_total IS NOT NULL AND progress_unit IS NULL;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', '', true);
END
$$;

ALTER TABLE app.robot_presence
  ADD CONSTRAINT robot_presence_progress_unit CHECK ((progress_unit IS NULL) = (progress_total IS NULL));

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
