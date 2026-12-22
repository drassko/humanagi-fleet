-- migrate:up
-- F-13 plan P4 (design §2, §7; the F-20a note): the worker's map rights, the
-- import's job and clean-up columns, the fail function and the imports sweep.
--
-- The worker (humanagi_worker, working as humanagi_worker_rw, ADR-0051) runs
-- map.import and map.grid in the job's tenant as the system, and the loop
-- maps.imports_sweep as its login, outside any tenant.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'humanagi_worker_rw') THEN
    RAISE EXCEPTION 'humanagi_worker_rw is missing: F-20a''s worker_roles migration must run first';
  END IF;
END
$$;

SET ROLE humanagi_owner;

-- The job that verifies the import (set by POST …/uploaded from enqueue's
-- result), and the incoming object still to delete. Every path that ends an
-- import with an incoming key (commit, failure, cancel, expiry) leaves the key
-- in cleanup_pending through the trigger below; only the sweep deletes
-- incoming objects, and it clears the column once the delete has succeeded,
-- so a failed delete is retried on the next tick.
ALTER TABLE app.map_imports
  ADD COLUMN job_id uuid,
  ADD COLUMN cleanup_pending text
    CHECK (cleanup_pending IS NULL OR length(cleanup_pending) BETWEEN 1 AND 512);
CREATE INDEX map_imports_cleanup ON app.map_imports (tenant_id) WHERE cleanup_pending IS NOT NULL;
CREATE INDEX map_imports_verifying ON app.map_imports (tenant_id, uploaded_at)
  WHERE state = 'verifying';

CREATE FUNCTION app.map_imports_end_cleanup() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  IF NEW.incoming_key IS NOT NULL AND OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL THEN
    NEW.cleanup_pending := NEW.incoming_key;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.map_imports_end_cleanup() FROM PUBLIC;
CREATE TRIGGER map_imports_end_cleanup BEFORE UPDATE ON app.map_imports
  FOR EACH ROW EXECUTE FUNCTION app.map_imports_end_cleanup();

-- The worker's tenant role (§7): reads every map table, writes what an import
-- commit and a grid write, nothing more.
GRANT SELECT ON app.site_maps, app.maps, app.map_bases, app.map_versions, app.route_nodes,
  app.route_edges, app.map_imports, app.map_grids TO humanagi_worker_rw;
GRANT INSERT ON app.site_maps, app.maps, app.map_bases, app.map_versions, app.route_nodes,
  app.route_edges, app.map_grids TO humanagi_worker_rw;
GRANT UPDATE (current_map_id, next_version) ON app.site_maps TO humanagi_worker_rw;
GRANT UPDATE (current_version_id, replaced_by_map_id, replaced_at, robot_map_id, robot_map_name,
  robot_graph_id, robot_graph_name) ON app.maps TO humanagi_worker_rw;
GRANT UPDATE (state, failure_reason, failure_detail, version_id, ended_at, graph_bytes, route_rows,
  frame_params) ON app.map_imports TO humanagi_worker_rw;
GRANT UPDATE (state, params, object_key, width, height, resolution_m, origin_x, origin_y, counts,
  warnings, failure_reason) ON app.map_grids TO humanagi_worker_rw;
GRANT EXECUTE ON FUNCTION app.map_site_checks(uuid, bytea, bytea, uuid, uuid, uuid) TO humanagi_worker_rw;
GRANT EXECUTE ON FUNCTION app.map_import_commit(uuid, jsonb) TO humanagi_worker_rw;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['site_maps', 'maps', 'map_bases', 'map_versions', 'route_nodes',
                           'route_edges', 'map_imports', 'map_grids'] LOOP
    EXECUTE format('ALTER POLICY tenant_isolation ON app.%I '
                   'TO humanagi_tenant_rw, humanagi_owner, humanagi_worker_rw', t);
  END LOOP;
END
$$;

-- A verifying import that failed before its commit (§2 step 5.5): the point
-- cloud or the upload was refused. Marks it failed with its reason and writes
-- the failed outcome row, as app.map_import_commit does for a site check.
-- Returns false, changing nothing, when the import has already ended (a
-- retry). In the caller's tenant context and transaction; the caller sets the
-- audit actor (the system).
CREATE FUNCTION app.map_import_fail(p_import uuid, p_reason text, p_detail jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_imp app.map_imports%ROWTYPE;
BEGIN
  SELECT * INTO v_imp FROM app.map_imports WHERE id = p_import FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no map import %', p_import USING ERRCODE = 'P0002';
  END IF;
  IF v_imp.state <> 'verifying' THEN
    RETURN false;
  END IF;
  UPDATE app.map_imports
  SET state = 'failed', failure_reason = p_reason, failure_detail = p_detail, ended_at = now(),
      graph_bytes = NULL, route_rows = NULL
  WHERE id = p_import;
  PERFORM app.audit_append('maps.import.requested', 'failed', v_imp.requested_seq, 'map_import', v_imp.id, -- audit-reviewed: F-13 P4 the worker's failed outcome of a map import, as the system (design §2 step 5.5)
    NULL, jsonb_build_object('site_id', v_imp.site_id, 'pcd_sha256', encode(v_imp.pcd_sha256, 'hex'),
      'graph_sha256', encode(v_imp.graph_sha256, 'hex'), 'requested_by', v_imp.created_by,
      'failure_reason', p_reason));
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION app.map_import_fail(uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.map_import_fail(uuid, text, jsonb) TO humanagi_worker_rw;

-- The imports sweep (§2; the F-20a note), the loop maps.imports_sweep, every
-- 60 s. Visits every tenant, as app.ingest_sweep_stale does (a recorded
-- relaxation, ADR-0037 note), under its own advisory lock (ADR-0050):
--   - awaiting_upload longer than p_link_ttl after the link was signed (or
--     the import was recorded, when no upload was needed): expired;
--   - verifying whose job is dead: failed, with processing_error, or expired
--     when the job expired; verifying longer than p_job_ttl after the upload
--     was reported: failed with processing_error (the backstop);
-- each with its failed outcome row, as the system, under the import's own
-- correlation ID. Returns the incoming keys still to delete, at most 500:
-- {"cleanup": [{"tenant_id", "import_id", "key"}], "expired": n, "failed": n},
-- or {"skipped": true} when another session holds the lock.
CREATE FUNCTION app.map_imports_sweep(p_link_ttl interval, p_job_ttl interval) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text[] := ARRAY[
    pg_catalog.current_setting('app.tenant_id', true), pg_catalog.current_setting('app.request_id', true),
    pg_catalog.current_setting('app.actor_kind', true), pg_catalog.current_setting('app.actor_id', true),
    pg_catalog.current_setting('app.on_behalf_of', true), pg_catalog.current_setting('app.person_id', true)];
  t record;
  r record;
  v_reason text;
  v_expired integer := 0;
  v_failed integer := 0;
  v_cleanup jsonb := '[]'::jsonb;
BEGIN
  IF p_link_ttl IS NULL OR p_link_ttl < interval '1 second'
     OR p_job_ttl IS NULL OR p_job_ttl < interval '1 second' THEN
    RAISE EXCEPTION 'the sweep''s times must be at least a second' USING ERRCODE = '22023';
  END IF;
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('humanagi.maps.imports-sweep', 0)) THEN
    RETURN '{"skipped": true}'::jsonb;
  END IF;
  PERFORM pg_catalog.set_config('app.actor_kind', 'system', true);
  PERFORM pg_catalog.set_config('app.actor_id', '', true);
  PERFORM pg_catalog.set_config('app.on_behalf_of', '', true);
  PERFORM pg_catalog.set_config('app.person_id', '', true);
  FOR t IN SELECT x.id FROM app.tenants x ORDER BY x.id
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t.id::text, true);
    FOR r IN
      SELECT i.id, i.state, i.requested_seq, i.site_id, i.pcd_sha256, i.graph_sha256, i.created_by,
             i.correlation_id, s.out_state AS job_state, s.out_dead_reason AS job_dead_reason,
             coalesce(i.link_signed_at, i.created_at) AS link_from, i.uploaded_at
      FROM app.map_imports i
      -- Through app.job_state, which reads the job in the current tenant:
      -- only the job functions read the slot table (ADR-0051).
      LEFT JOIN LATERAL app.job_state(i.job_id) s ON i.job_id IS NOT NULL
      WHERE i.tenant_id = t.id AND i.state IN ('awaiting_upload', 'verifying')
      ORDER BY i.created_at
      FOR UPDATE OF i
    LOOP
      v_reason := NULL;
      IF r.state = 'awaiting_upload' AND r.link_from < now() - p_link_ttl THEN
        v_reason := 'expired';
      ELSIF r.state = 'verifying' AND r.job_state = 'dead' THEN
        v_reason := CASE WHEN r.job_dead_reason = 'expired' THEN 'expired' ELSE 'processing_error' END;
      ELSIF r.state = 'verifying' AND r.uploaded_at < now() - p_job_ttl THEN
        v_reason := 'processing_error';
      END IF;
      CONTINUE WHEN v_reason IS NULL;
      PERFORM pg_catalog.set_config('app.request_id', r.correlation_id, true);
      UPDATE app.map_imports
      SET state = CASE WHEN r.state = 'awaiting_upload' THEN 'expired' ELSE 'failed' END,
          failure_reason = v_reason, ended_at = now(), graph_bytes = NULL, route_rows = NULL
      WHERE id = r.id;
      PERFORM app.audit_append('maps.import.requested', 'failed', r.requested_seq, 'map_import', r.id, -- audit-reviewed: F-13 P4 the sweep's failed outcome of an expired or stuck map import, as the system (design §2)
        NULL, jsonb_build_object('site_id', r.site_id, 'pcd_sha256', encode(r.pcd_sha256, 'hex'),
          'graph_sha256', encode(r.graph_sha256, 'hex'), 'requested_by', r.created_by,
          'failure_reason', v_reason));
      IF r.state = 'awaiting_upload' THEN
        v_expired := v_expired + 1;
      ELSE
        v_failed := v_failed + 1;
      END IF;
    END LOOP;
    SELECT v_cleanup || coalesce(jsonb_agg(jsonb_build_object(
             'tenant_id', c.tenant_id, 'import_id', c.id, 'key', c.cleanup_pending)), '[]'::jsonb)
    INTO v_cleanup
    FROM (SELECT i.tenant_id, i.id, i.cleanup_pending FROM app.map_imports i
          WHERE i.tenant_id = t.id AND i.cleanup_pending IS NOT NULL
          ORDER BY i.ended_at LIMIT greatest(0, 500 - jsonb_array_length(v_cleanup))) c;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved[1], ''), true);
  PERFORM pg_catalog.set_config('app.request_id', coalesce(v_saved[2], ''), true);
  PERFORM pg_catalog.set_config('app.actor_kind', coalesce(v_saved[3], ''), true);
  PERFORM pg_catalog.set_config('app.actor_id', coalesce(v_saved[4], ''), true);
  PERFORM pg_catalog.set_config('app.on_behalf_of', coalesce(v_saved[5], ''), true);
  PERFORM pg_catalog.set_config('app.person_id', coalesce(v_saved[6], ''), true);
  RETURN jsonb_build_object('cleanup', v_cleanup, 'expired', v_expired, 'failed', v_failed);
END
$$;
REVOKE ALL ON FUNCTION app.map_imports_sweep(interval, interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.map_imports_sweep(interval, interval) TO humanagi_worker;

-- After the sweep has deleted incoming objects: clears their cleanup_pending,
-- only where it still names the deleted key. Returns how many were cleared.
CREATE FUNCTION app.map_imports_cleaned(p_done jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  d record;
  v_count integer := 0;
  v_n integer;
BEGIN
  IF p_done IS NULL OR jsonb_typeof(p_done) <> 'array' THEN
    RAISE EXCEPTION 'expected an array of {tenant_id, import_id, key}' USING ERRCODE = '22023';
  END IF;
  FOR d IN SELECT x.tenant_id, x.import_id, x.key
           FROM jsonb_to_recordset(p_done) AS x(tenant_id uuid, import_id uuid, key text)
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', d.tenant_id::text, true);
    UPDATE app.map_imports SET cleanup_pending = NULL
    WHERE tenant_id = d.tenant_id AND id = d.import_id AND cleanup_pending = d.key;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_count := v_count + v_n;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
  RETURN v_count;
END
$$;
REVOKE ALL ON FUNCTION app.map_imports_cleaned(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.map_imports_cleaned(jsonb) TO humanagi_worker;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
