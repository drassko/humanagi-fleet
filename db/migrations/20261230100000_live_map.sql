-- Live map (F-14a, plan P2; design docs/designs/F-14a-live-map.md, Technical
-- Plan §3 and §6; ADR-0011 F-14a amendment).
--   telemetry_samples.site_id   the site a position was taken at; null before F-14a
--   site_map_periods            from current_from on, the version is the site's
--                               current one (append-only; F-15's publishing adds rows)
--   map_import_commit           F-13's body, verbatim, plus the period row and
--                               site.maps.changed on a successful commit
-- The index on telemetry_samples is the next migration (outside a transaction).
-- migrate:up

SET LOCAL ROLE humanagi_owner;

ALTER TABLE app.telemetry_samples ADD COLUMN site_id uuid;
COMMENT ON COLUMN app.telemetry_samples.site_id IS
  'the site the robot was at when the sample was taken (F-14a); null before F-14a';

CREATE TABLE app.site_map_periods (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  map_id uuid NOT NULL,
  version_id uuid NOT NULL,
  number integer NOT NULL CHECK (number >= 1),
  current_from timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, site_id, current_from, number),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, map_id) REFERENCES app.maps (tenant_id, id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id)
);
CREATE TRIGGER site_map_periods_append_only BEFORE UPDATE OR DELETE ON app.site_map_periods
  FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();
ALTER TABLE app.site_map_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.site_map_periods FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.site_map_periods FOR ALL
  TO humanagi_tenant_rw, humanagi_owner, humanagi_worker_rw
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));
GRANT SELECT, INSERT ON app.site_map_periods TO humanagi_tenant_rw, humanagi_worker_rw;

CREATE OR REPLACE FUNCTION app.map_import_commit(p_import uuid, p_base jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_imp app.map_imports%ROWTYPE;
  v_site app.site_maps%ROWTYPE;
  v_checks text[];
  v_map_id uuid;
  v_base_id uuid;
  v_new_base boolean := false;
  v_number integer;
  v_version_id uuid := gen_random_uuid();
  v_robot_map uuid;
  v_robot_graph uuid;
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

  v_robot_map := NULLIF(v_imp.graph_header ->> 'map_id', '')::uuid;
  v_robot_graph := NULLIF(v_imp.graph_header ->> 'graph_id', '')::uuid;
  v_checks := app.map_site_checks(v_imp.site_id, v_imp.pcd_sha256, v_imp.graph_sha256,
                                  v_robot_map, v_robot_graph, v_imp.id);
  IF cardinality(v_checks) > 0 THEN
    UPDATE app.map_imports
    SET state = 'failed', failure_reason = v_checks[1], failure_detail = to_jsonb(v_checks),
        ended_at = now(), graph_bytes = NULL, route_rows = NULL
    WHERE id = v_imp.id;
    PERFORM app.audit_append('maps.import.requested', 'failed', v_imp.requested_seq, 'map_import', v_imp.id, -- audit-reviewed: F-13 the worker's failed outcome of a map import, as the system (design §2, §7)
      NULL, jsonb_build_object('site_id', v_imp.site_id, 'pcd_sha256', encode(v_imp.pcd_sha256, 'hex'),
        'graph_sha256', encode(v_imp.graph_sha256, 'hex'), 'requested_by', v_imp.created_by,
        'failure_reason', v_checks[1]));
    RETURN NULL;
  END IF;

  -- The current Map, when the cloud is its base; otherwise a new Map.
  SELECT b.map_id, b.id INTO v_map_id, v_base_id FROM app.map_bases b
  WHERE b.map_id = v_site.current_map_id AND b.sha256 = v_imp.pcd_sha256;
  IF v_map_id IS NULL THEN
    v_map_id := v_imp.map_id;
    v_new_base := true;
    INSERT INTO app.maps (id, tenant_id, site_id, robot_map_id, robot_map_name, robot_graph_id,
                          robot_graph_name, import_id, created_by)
    VALUES (v_map_id, v_imp.tenant_id, v_imp.site_id, v_robot_map, v_imp.graph_header ->> 'map_name',
            v_robot_graph, v_imp.graph_header ->> 'graph_name', v_imp.id, v_imp.created_by);
    INSERT INTO app.map_bases (tenant_id, map_id, object_key, file_name, size, sha256, point_count,
                               bounds, pcd_header)
    VALUES (v_imp.tenant_id, v_map_id, p_base ->> 'object_key', v_imp.pcd_file_name,
            (p_base ->> 'size')::bigint, v_imp.pcd_sha256, (p_base ->> 'point_count')::integer,
            p_base -> 'bounds', p_base -> 'pcd_header')
    RETURNING id INTO v_base_id;
  ELSIF v_imp.map_id <> v_map_id THEN
    RAISE EXCEPTION 'map import % names map %, but its base belongs to %', v_imp.id, v_imp.map_id, v_map_id
      USING ERRCODE = 'P0001';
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
  -- F-14a: the version is current from now (Technical Plan §6), and pages
  -- watching the site re-read its maps (site.maps.changed, ADR-0011 F-14a
  -- amendment). Only here: not on a failed check or an already-committed import.
  INSERT INTO app.site_map_periods (tenant_id, site_id, map_id, version_id, number, current_from)
  VALUES (v_imp.tenant_id, v_imp.site_id, v_map_id, v_version_id, v_number, now());
  PERFORM pg_notify('hf_live_site', jsonb_build_object(
    'v', 1, 'type', 'site.maps.changed', 'tenantId', v_imp.tenant_id, 'siteId', v_imp.site_id,
    'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text);
  RETURN v_number;
END
$$;

RESET ROLE;

-- data step, run as the migration login (as the data steps of
-- 20261213000100_tenancy.sql): every version so far became current when it was
-- created (F-13's invariant), so its period starts at created_at.
INSERT INTO app.site_map_periods (tenant_id, site_id, map_id, version_id, number, current_from)
SELECT tenant_id, site_id, map_id, id, number, created_at FROM app.map_versions;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
