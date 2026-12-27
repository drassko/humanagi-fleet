-- F-16 route planning engine, phase P1 (docs/designs/F-16-route-planning-engine.md, plan item 10).
--   table         route_travel_tables (one row per version: ready, too_large or failed; forced RLS)
--   functions     route_tables_put (insert, or replace a stale row), map_import_commit (also
--                 enqueues routes.tables for the version it makes current)
--   data step     one routes.tables job per current version without a row of engine version 1
-- migrate:up

SET LOCAL ROLE humanagi_owner;

-- A version's travel tables (TP §3): blob format 1 when ready; too_large above 1,000 nodes;
-- failed with the build's error code. Replaced only by a higher engine version.
CREATE TABLE app.route_travel_tables (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  version_id uuid NOT NULL,
  engine_version integer NOT NULL CHECK (engine_version >= 1),
  status text NOT NULL CHECK (status IN ('ready', 'too_large', 'failed')),
  node_count integer NOT NULL CHECK (node_count >= 0),
  tables bytea,
  error_code text CHECK (error_code IS NULL OR length(error_code) BETWEEN 1 AND 64),
  built_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, version_id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id),
  CONSTRAINT route_travel_tables_ready CHECK ((status = 'ready') = (tables IS NOT NULL)),
  CONSTRAINT route_travel_tables_failed CHECK ((status = 'failed') = (error_code IS NOT NULL))
);
ALTER TABLE app.route_travel_tables ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.route_travel_tables FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.route_travel_tables FOR ALL
  TO humanagi_tenant_rw, humanagi_owner, humanagi_worker_rw
  USING (tenant_id = (SELECT app.current_tenant())) WITH CHECK (tenant_id = (SELECT app.current_tenant()));
GRANT SELECT ON app.route_travel_tables TO humanagi_tenant_rw, humanagi_worker_rw;

-- Writes a version's tables for the caller's tenant (TP §3): inserts the row when none exists;
-- replaces it when its engine version is lower than the given one; otherwise changes nothing.
-- Returns true when it wrote.
CREATE FUNCTION app.route_tables_put(p_version uuid, p_engine_version integer, p_status text,
    p_node_count integer, p_tables bytea, p_error_code text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_tenant uuid := app.current_tenant();
  v_rows integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.map_versions v WHERE v.id = p_version AND v.tenant_id = v_tenant) THEN
    RAISE EXCEPTION 'no such version' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO app.route_travel_tables (tenant_id, version_id, engine_version, status, node_count, tables, error_code)
  VALUES (v_tenant, p_version, p_engine_version, p_status, p_node_count, p_tables, p_error_code)
  ON CONFLICT (tenant_id, version_id) DO UPDATE
    SET engine_version = excluded.engine_version, status = excluded.status,
        node_count = excluded.node_count, tables = excluded.tables,
        error_code = excluded.error_code, built_at = now()
    WHERE app.route_travel_tables.engine_version < excluded.engine_version;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END
$$;
REVOKE ALL ON FUNCTION app.route_tables_put(uuid, integer, text, integer, bytea, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.route_tables_put(uuid, integer, text, integer, bytea, text) TO humanagi_worker_rw;

-- The import commit: its latest body (20270101100000_map_editor.sql:606-757), copied verbatim,
-- plus the routes.tables enqueue for the version it makes current (plan item 10).
CREATE OR REPLACE FUNCTION app.map_import_commit(p_import uuid, p_base jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_imp app.map_imports%ROWTYPE;
  v_site app.site_maps%ROWTYPE;
  v_checks text[];
  v_current_version uuid;
  v_map_id uuid;
  v_base_id uuid;
  v_new_base boolean := false;
  v_number integer;
  v_version_id uuid := gen_random_uuid();
  v_robot_map uuid;
  v_robot_graph uuid;
  v_next_node integer;
  v_closed uuid;
BEGIN
  SELECT * INTO v_imp FROM app.map_imports WHERE id = p_import FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no map import %', p_import USING ERRCODE = 'P0002';
  END IF;
  IF v_imp.state = 'committed' THEN
    RETURN (SELECT v.number FROM app.map_versions v WHERE v.id = v_imp.version_id);
  END IF;
  IF v_imp.state <> 'verifying' THEN
    RAISE EXCEPTION 'map import % is %, not verifying', p_import, v_imp.state USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO app.site_maps (tenant_id, site_id) VALUES (v_imp.tenant_id, v_imp.site_id)
  ON CONFLICT DO NOTHING;
  SELECT * INTO v_site FROM app.site_maps WHERE site_id = v_imp.site_id FOR UPDATE;
  SELECT m.current_version_id INTO v_current_version FROM app.maps m WHERE m.id = v_site.current_map_id;

  v_robot_map := NULLIF(v_imp.graph_header ->> 'map_id', '')::uuid;
  v_robot_graph := NULLIF(v_imp.graph_header ->> 'graph_id', '')::uuid;
  v_checks := app.map_site_checks(v_imp.site_id, v_imp.pcd_sha256, v_imp.graph_sha256,
                                  v_robot_map, v_robot_graph, v_imp.id);
  IF v_imp.base_version_id IS DISTINCT FROM v_current_version THEN
    v_checks := array_append(v_checks, 'map_changed');
  END IF;
  v_checks := v_checks || app.map_editor_checks(v_imp.site_id, v_imp.pcd_sha256, v_imp.remap_confirmed);
  IF cardinality(v_checks) > 0 THEN
    UPDATE app.map_imports
    SET state = 'failed', failure_reason = v_checks[1], failure_detail = to_jsonb(v_checks),
        ended_at = now(), graph_bytes = NULL, route_rows = NULL
    WHERE id = v_imp.id;
    PERFORM app.audit_append('maps.import.requested', 'failed', v_imp.requested_seq, 'map_import', v_imp.id, -- audit-reviewed: F-13 the worker's failed outcome of a map import, as the system (design §2, §7; F-15a adds map_changed and the editor checks)
      NULL, jsonb_build_object('site_id', v_imp.site_id, 'pcd_sha256', encode(v_imp.pcd_sha256, 'hex'),
        'graph_sha256', encode(v_imp.graph_sha256, 'hex'), 'requested_by', v_imp.created_by,
        'failure_reason', v_checks[1]));
    RETURN NULL;
  END IF;

  -- F-15a: the counter starts above everything the file and its robots know.
  v_next_node := 1000 + greatest(
    coalesce((v_imp.graph_header ->> 'next_node_id')::integer, 0),
    coalesce((SELECT max((n ->> 'node_id')::integer) FROM jsonb_array_elements(v_imp.route_rows -> 'nodes') n),
             -1) + 1);

  -- The current Map, when the cloud is its base; otherwise a new Map.
  SELECT b.map_id, b.id INTO v_map_id, v_base_id FROM app.map_bases b
  WHERE b.map_id = v_site.current_map_id AND b.sha256 = v_imp.pcd_sha256;
  IF v_map_id IS NULL THEN
    v_map_id := v_imp.map_id;
    v_new_base := true;
    INSERT INTO app.maps (id, tenant_id, site_id, robot_map_id, robot_map_name, robot_graph_id,
                          robot_graph_name, import_id, created_by, next_node_id, replaces_map_id)
    VALUES (v_map_id, v_imp.tenant_id, v_imp.site_id, v_robot_map, v_imp.graph_header ->> 'map_name',
            v_robot_graph, v_imp.graph_header ->> 'graph_name', v_imp.id, v_imp.created_by, v_next_node,
            v_site.current_map_id);
    INSERT INTO app.map_bases (tenant_id, map_id, object_key, file_name, size, sha256, point_count,
                               bounds, pcd_header)
    VALUES (v_imp.tenant_id, v_map_id, p_base ->> 'object_key', v_imp.pcd_file_name,
            (p_base ->> 'size')::bigint, v_imp.pcd_sha256, (p_base ->> 'point_count')::integer,
            p_base -> 'bounds', p_base -> 'pcd_header')
    RETURNING id INTO v_base_id;
  ELSIF v_imp.map_id <> v_map_id THEN
    RAISE EXCEPTION 'map import % names map %, but its base belongs to %', v_imp.id, v_imp.map_id, v_map_id
      USING ERRCODE = 'P0001';
  ELSE
    UPDATE app.maps SET next_node_id = greatest(next_node_id, v_next_node) WHERE id = v_map_id;
  END IF;

  v_number := v_site.next_version;
  UPDATE app.site_maps SET next_version = next_version + 1 WHERE site_id = v_imp.site_id;
  INSERT INTO app.map_versions (id, tenant_id, site_id, map_id, base_id, number, origin, graph_file_name,
                                graph_file_key, graph_file_sha256, graph_header, edge_settings, warnings,
                                created_by)
  VALUES (v_version_id, v_imp.tenant_id, v_imp.site_id, v_map_id, v_base_id, v_number, 'import',
          v_imp.graph_file_name, p_base ->> 'graph_file_key', v_imp.graph_sha256, v_imp.graph_header,
          v_imp.edge_settings, v_imp.warnings, v_imp.created_by);
  INSERT INTO app.route_nodes (tenant_id, version_id, node_id, name, position, q_w, q_x, q_y, q_z, neighbors)
  SELECT v_imp.tenant_id, v_version_id, n.node_id, n.name,
         public.ST_SetSRID(public.ST_MakePoint(n.x, n.y, n.z), 0), n.q_w, n.q_x, n.q_y, n.q_z,
         ARRAY(SELECT jsonb_array_elements_text(n.neighbors)::integer)
  FROM jsonb_to_recordset(v_imp.route_rows -> 'nodes') AS n(
    node_id integer, name text, x double precision, y double precision, z double precision,
    q_w double precision, q_x double precision, q_y double precision, q_z double precision,
    neighbors jsonb);
  INSERT INTO app.route_edges (tenant_id, version_id, node_a, node_b, length_m, blind, speed)
  SELECT v_imp.tenant_id, v_version_id, e.node_a, e.node_b, e.length_m, e.blind, e.speed
  FROM jsonb_to_recordset(v_imp.route_rows -> 'edges') AS e(
    node_a integer, node_b integer, length_m double precision, blind boolean, speed real);
  -- Imports recorded before F-15a have no extra_keys; the backfill job fills them.
  IF v_imp.extra_keys IS NOT NULL THEN
    INSERT INTO app.map_version_extras (tenant_id, version_id, extra_keys)
    VALUES (v_imp.tenant_id, v_version_id, v_imp.extra_keys);
  END IF;

  UPDATE app.maps
  SET current_version_id = v_version_id,
      robot_map_id = coalesce(robot_map_id, v_robot_map),
      robot_map_name = coalesce(robot_map_name, v_imp.graph_header ->> 'map_name'),
      robot_graph_id = coalesce(robot_graph_id, v_robot_graph),
      robot_graph_name = coalesce(robot_graph_name, v_imp.graph_header ->> 'graph_name'),
      replaced_by_map_id = NULL, replaced_at = NULL
  WHERE id = v_map_id;
  IF v_site.current_map_id IS DISTINCT FROM v_map_id THEN
    UPDATE app.maps SET replaced_by_map_id = v_map_id, replaced_at = now()
    WHERE id = v_site.current_map_id;
    UPDATE app.site_maps SET current_map_id = v_map_id WHERE site_id = v_imp.site_id;
    -- F-15a: the replaced Map's draft could no longer publish (Technical Plan §12).
    UPDATE app.map_drafts SET state = 'closed', holder_id = NULL, lease_expires_at = NULL, updated_at = now()
    WHERE map_id = v_site.current_map_id AND state <> 'closed'
    RETURNING map_id INTO v_closed;
    IF v_closed IS NOT NULL THEN
      PERFORM app.audit_append('maps.draft.discarded', 'done', NULL, 'map', v_closed, -- audit-reviewed: F-15a a re-map closes the replaced Map's draft, as the system (design §12)
        NULL, jsonb_build_object('site_id', v_imp.site_id, 'reason', 'remap'));
    END IF;
  END IF;
  IF v_new_base THEN
    INSERT INTO app.map_grids (tenant_id, base_id, algo_version)
    VALUES (v_imp.tenant_id, v_base_id, coalesce((p_base ->> 'grid_algo_version')::integer, 1));
  END IF;

  UPDATE app.map_imports
  SET state = 'committed', version_id = v_version_id, ended_at = now(), graph_bytes = NULL, route_rows = NULL
  WHERE id = v_imp.id;
  PERFORM app.audit_append('maps.import.requested', 'succeeded', v_imp.requested_seq, 'map_import', v_imp.id, -- audit-reviewed: F-13 the worker's succeeded outcome of a map import, as the system (design §2, §7)
    NULL, jsonb_build_object('site_id', v_imp.site_id, 'pcd_sha256', encode(v_imp.pcd_sha256, 'hex'),
      'graph_sha256', encode(v_imp.graph_sha256, 'hex'), 'requested_by', v_imp.created_by,
      'version_number', v_number));
  INSERT INTO app.site_map_periods (tenant_id, site_id, map_id, version_id, number, current_from)
  VALUES (v_imp.tenant_id, v_imp.site_id, v_map_id, v_version_id, v_number, now());
  PERFORM pg_notify('hf_live_site', jsonb_build_object(
    'v', 1, 'type', 'site.maps.changed', 'tenantId', v_imp.tenant_id, 'siteId', v_imp.site_id,
    'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text);
  -- F-16 (plan item 10): the version it makes current gets its travel tables.
  PERFORM app.job_enqueue('routes.tables', jsonb_build_object('versionId', v_version_id),
                          jsonb_build_object('uniqueKey', 'route-tables:' || v_version_id));
  RETURN v_number;
END
$$;

RESET ROLE;

-- data step, run as the migration login (as 20270101100000_map_editor.sql's), per tenant with
-- the tenant and request settings app.job_enqueue needs: one routes.tables job for every
-- version that is current for its Map and has no row of engine version 1. A migration that
-- raises ENGINE_VERSION repeats this block with its number (TP §3).
DO $$
DECLARE
  t uuid;
  v record;
BEGIN
  FOR t IN SELECT DISTINCT m.tenant_id FROM app.maps m ORDER BY 1
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
    PERFORM pg_catalog.set_config('app.request_id', 'migration-20270115100000', true);
    FOR v IN
      SELECT m.current_version_id AS id FROM app.maps m
      WHERE m.tenant_id = t AND m.current_version_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM app.route_travel_tables r
                        WHERE r.version_id = m.current_version_id AND r.engine_version >= 1)
    LOOP
      PERFORM app.job_enqueue('routes.tables', jsonb_build_object('versionId', v.id),
                              jsonb_build_object('uniqueKey', 'route-tables:' || v.id));
    END LOOP;
  END LOOP;
END
$$;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
