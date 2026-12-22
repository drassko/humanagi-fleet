-- Two fixes from the F-13 drift report (2026-12-22; design
-- docs/designs/F-13-map-upload.md §3, §13):
--   - the site checks read the current Map's base through its current version.
--     20261226100000_maps.sql took the Map's oldest base, which is the same
--     while a Map has one base; F-15's clean-up brush adds derived bases, and a
--     new import must be compared with the base the current version uses;
--   - the imports sweep also returns the imports it ended,
--     {"ended": [{"tenant_id", "site_id", "import_id", "correlation_id",
--     "state", "reason"}]}, so the worker logs one maps.import.failed line per
--     import, as for the imports the job ends. Nothing else changes.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

CREATE OR REPLACE FUNCTION app.map_site_checks(
  p_site uuid, p_pcd_sha256 bytea, p_graph_sha256 bytea, p_robot_map_id uuid,
  p_robot_graph_id uuid, p_exclude_import uuid
) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_reasons text[] := '{}';
  v_current app.maps%ROWTYPE;
  v_current_sha bytea;
  v_current_graph_sha bytea;
BEGIN
  IF EXISTS (SELECT 1 FROM app.map_imports i
             WHERE i.site_id = p_site AND i.state IN ('awaiting_upload', 'verifying')
               AND i.id IS DISTINCT FROM p_exclude_import) THEN
    RETURN ARRAY['import_in_progress'];
  END IF;
  IF p_pcd_sha256 IS NULL THEN
    RETURN v_reasons;
  END IF;

  SELECT m.* INTO v_current FROM app.site_maps s JOIN app.maps m ON m.id = s.current_map_id
  WHERE s.site_id = p_site;
  IF v_current.id IS NOT NULL THEN
    SELECT b.sha256, v.graph_file_sha256 INTO v_current_sha, v_current_graph_sha
    FROM app.map_versions v JOIN app.map_bases b ON b.id = v.base_id
    WHERE v.id = v_current.current_version_id;
  END IF;

  IF p_robot_map_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM app.maps m WHERE m.robot_map_id = p_robot_map_id AND m.site_id <> p_site) THEN
    v_reasons := array_append(v_reasons, 'map_on_other_site');
  END IF;
  IF EXISTS (SELECT 1 FROM app.maps m
             WHERE m.site_id = p_site AND m.id IS DISTINCT FROM v_current.id
               AND (m.robot_map_id = p_robot_map_id
                    OR EXISTS (SELECT 1 FROM app.map_bases b
                               WHERE b.map_id = m.id AND b.sha256 = p_pcd_sha256))) THEN
    v_reasons := array_append(v_reasons, 'replaced_map');
  END IF;
  IF v_current_sha = p_pcd_sha256 AND v_current.robot_map_id IS NOT NULL
     AND p_robot_map_id IS NOT NULL AND v_current.robot_map_id <> p_robot_map_id THEN
    v_reasons := array_append(v_reasons, 'map_id_conflict');
  END IF;
  IF v_current.robot_map_id IS NOT NULL AND v_current.robot_map_id = p_robot_map_id
     AND v_current.robot_graph_id IS NOT NULL AND p_robot_graph_id IS NOT NULL
     AND v_current.robot_graph_id <> p_robot_graph_id THEN
    v_reasons := array_append(v_reasons, 'second_graph');
  END IF;
  IF v_current_sha = p_pcd_sha256 AND v_current_graph_sha = p_graph_sha256 THEN
    v_reasons := array_append(v_reasons, 'already_current');
  END IF;
  RETURN v_reasons;
END
$$;

CREATE OR REPLACE FUNCTION app.map_imports_sweep(p_link_ttl interval, p_job_ttl interval) RETURNS jsonb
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
  v_ended jsonb := '[]'::jsonb;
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
      v_ended := v_ended || jsonb_build_object(
        'tenant_id', t.id, 'site_id', r.site_id, 'import_id', r.id,
        'correlation_id', r.correlation_id,
        'state', CASE WHEN r.state = 'awaiting_upload' THEN 'expired' ELSE 'failed' END,
        'reason', v_reason);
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
  RETURN jsonb_build_object('cleanup', v_cleanup, 'ended', v_ended,
                            'expired', v_expired, 'failed', v_failed);
END
$$;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
