-- F-15a plan item 25a (design Technical Plan §16): the one-off map.backfill_keys
-- job, per tenant with a map version, which stores each existing version's
-- unknown top-level keys (app.map_version_extras) from its graph file. It lands
-- with its handler (P3), so it can't expire before a worker serves it. Data
-- only; run as the migration login, as 20270101100000_map_editor.sql's data step,
-- with the tenant and request settings app.job_enqueue needs.
-- migrate:up

DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT DISTINCT v.tenant_id FROM app.map_versions v ORDER BY 1
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
    PERFORM pg_catalog.set_config('app.request_id', 'migration-20270104100000', true);
    PERFORM app.job_enqueue('map.backfill_keys', '{}'::jsonb,
                            jsonb_build_object('uniqueKey', 'map-backfill-keys'));
  END LOOP;
END
$$;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
