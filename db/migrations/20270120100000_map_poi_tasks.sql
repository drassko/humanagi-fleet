-- F-15d POI tasks, phase P1 (docs/designs/F-15d-poi-tasks.md, plan item 17).
--   columns       map_pois.tasks: each POI's capture settings in a published version, one entry per
--                 capturing slot ({action, params, effective, sensorType}, TP §3). Versions
--                 published before F-15d read '{}' (the robot's own defaults, F15d-D9). The table
--                 stays append-only; adding a column with a constant default fires no trigger.
--   functions     map_publish_commit (base: 20270112100000_map_pois.sql, lines 84–212), unchanged
--                 except that its map_pois INSERT also writes the parked tasks. SECURITY INVOKER,
--                 its search_path, owner and grants stay.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

ALTER TABLE app.map_pois
  ADD COLUMN tasks jsonb NOT NULL DEFAULT '{}'
    CONSTRAINT map_pois_tasks_object CHECK (jsonb_typeof(tasks) = 'object'),
  ADD CONSTRAINT map_pois_tasks_need_type
    CHECK (sensor_platform_type_id IS NOT NULL OR tasks = '{}'::jsonb);

CREATE OR REPLACE FUNCTION app.map_publish_commit(p_publish uuid, p_graph_file_key text, p_grid_warnings jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_pub app.map_publishes%ROWTYPE;
  v_site app.site_maps%ROWTYPE;
  v_current uuid;
  v_base_id uuid;
  v_number integer;
  v_header jsonb;
  v_highest integer;
BEGIN
  SELECT * INTO v_pub FROM app.map_publishes WHERE id = p_publish FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no map publish %', p_publish USING ERRCODE = 'P0002';
  END IF;
  IF v_pub.state = 'committed' THEN
    RETURN (SELECT v.number FROM app.map_versions v WHERE v.id = v_pub.version_id);
  END IF;
  IF v_pub.state = 'failed' THEN
    RETURN NULL;
  END IF;

  INSERT INTO app.site_maps (tenant_id, site_id) VALUES (v_pub.tenant_id, v_pub.site_id)
  ON CONFLICT DO NOTHING;
  SELECT * INTO v_site FROM app.site_maps WHERE site_id = v_pub.site_id FOR UPDATE;
  IF v_site.current_map_id IS DISTINCT FROM v_pub.map_id THEN
    PERFORM app.map_publish_fail(v_pub.id, 'map_not_current', NULL);
    RETURN NULL;
  END IF;
  SELECT m.current_version_id INTO v_current FROM app.maps m WHERE m.id = v_pub.map_id;
  IF v_current IS DISTINCT FROM v_pub.site_version_id THEN
    PERFORM app.map_publish_fail(v_pub.id, 'map_changed', NULL);
    RETURN NULL;
  END IF;
  -- F-15b (TP §6): a poi_id belongs to one site; refused before anything is written.
  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(coalesce(v_pub.rows -> 'pois', '[]')) AS p(poi_id uuid)
    JOIN app.map_pois mp ON mp.poi_id = p.poi_id AND mp.site_id <> v_pub.site_id) THEN
    PERFORM app.map_publish_fail(v_pub.id, 'poi_other_site', NULL);
    RETURN NULL;
  END IF;

  SELECT v.base_id INTO v_base_id FROM app.map_versions v WHERE v.id = v_pub.base_version_id;
  v_number := v_site.next_version;
  UPDATE app.site_maps SET next_version = next_version + 1 WHERE site_id = v_pub.site_id;
  v_header := jsonb_build_object(
    'map_id', v_pub.rows -> 'header' -> 'map_id', 'map_name', v_pub.rows -> 'header' -> 'map_name',
    'graph_id', v_pub.rows -> 'header' -> 'graph_id', 'graph_name', v_pub.rows -> 'header' -> 'graph_name',
    'next_node_id', v_pub.window_start);
  INSERT INTO app.map_versions (id, tenant_id, site_id, map_id, base_id, number, origin, graph_file_name,
                                graph_file_key, graph_file_sha256, graph_header, edge_settings, warnings,
                                note, created_by, draft_base_version_id, settings, findings,
                                graph_canonical_sha256)
  VALUES (v_pub.version_id, v_pub.tenant_id, v_pub.site_id, v_pub.map_id, v_base_id, v_number, 'published',
          'map-v' || v_number || '.json', p_graph_file_key, v_pub.graph_sha256, v_header,
          NULLIF(v_pub.rows -> 'edge_settings', '[]'::jsonb), '[]', v_pub.note, v_pub.created_by,
          v_pub.base_version_id, coalesce(v_pub.rows -> 'settings', '{"assumed_robot_speed_mps":0.5}'),
          v_pub.findings || coalesce(p_grid_warnings, '[]'), v_pub.graph_canonical_sha256);
  INSERT INTO app.route_nodes (tenant_id, version_id, node_id, name, position, q_w, q_x, q_y, q_z, neighbors,
                               dock, z_source)
  SELECT v_pub.tenant_id, v_pub.version_id, n.node_id, n.name,
         public.ST_SetSRID(public.ST_MakePoint(n.x, n.y, n.z), 0), n.q_w, n.q_x, n.q_y, n.q_z,
         ARRAY(SELECT jsonb_array_elements_text(n.neighbors)::integer),
         coalesce(n.dock, false), coalesce(n.z_source, 'robot')
  FROM jsonb_to_recordset(v_pub.rows -> 'nodes') AS n(
    node_id integer, name text, x double precision, y double precision, z double precision,
    q_w double precision, q_x double precision, q_y double precision, q_z double precision,
    neighbors jsonb, dock boolean, z_source text);
  -- F-15d (TP §3): each POI's capture settings, one entry per capturing slot.
  INSERT INTO app.map_pois (tenant_id, version_id, poi_id, site_id, node_id, name, sensor_platform_type_id,
                            sensor_platform_type_major, aim, tasks)
  SELECT v_pub.tenant_id, v_pub.version_id, p.poi_id, v_pub.site_id, p.node_id, p.name,
         p.sensor_platform_type_id, p.sensor_platform_type_major, coalesce(p.aim, '[]'),
         coalesce(p.tasks, '{}')
  FROM jsonb_to_recordset(coalesce(v_pub.rows -> 'pois', '[]')) AS p(
    poi_id uuid, node_id integer, name text, sensor_platform_type_id text,
    sensor_platform_type_major integer, aim jsonb, tasks jsonb);
  INSERT INTO app.route_edges (tenant_id, version_id, node_a, node_b, length_m, blind, speed, direction,
                               cost_factor)
  SELECT v_pub.tenant_id, v_pub.version_id, e.node_a, e.node_b, e.length_m, coalesce(e.blind, false),
         e.speed, coalesce(e.direction, 'both'), e.cost_factor
  FROM jsonb_to_recordset(v_pub.rows -> 'edges') AS e(
    node_a integer, node_b integer, length_m double precision, blind boolean, speed real,
    direction text, cost_factor real);
  INSERT INTO app.map_zones (tenant_id, version_id, zone_id, kind, geometry, speed_limit_mps, z_min, z_max,
                             name)
  SELECT v_pub.tenant_id, v_pub.version_id, z.zone_id, z.kind,
         public.ST_SetSRID(public.ST_GeomFromGeoJSON(z.geometry::text), 0), z.speed_limit_mps,
         z.z_min, z.z_max, z.name
  FROM jsonb_to_recordset(coalesce(v_pub.rows -> 'zones', '[]')) AS z(
    zone_id uuid, kind text, geometry jsonb, speed_limit_mps real, z_min double precision,
    z_max double precision, name text);
  INSERT INTO app.map_notes (tenant_id, version_id, note_id, position, text)
  SELECT v_pub.tenant_id, v_pub.version_id, x.note_id, public.ST_SetSRID(public.ST_MakePoint(x.x, x.y), 0),
         x.text
  FROM jsonb_to_recordset(coalesce(v_pub.rows -> 'notes', '[]')) AS x(
    note_id uuid, x double precision, y double precision, text text);
  INSERT INTO app.map_version_extras (tenant_id, version_id, extra_keys)
  VALUES (v_pub.tenant_id, v_pub.version_id, coalesce(v_pub.rows -> 'extra_keys', '[]'));

  SELECT max(n.node_id) INTO v_highest FROM app.route_nodes n WHERE n.version_id = v_pub.version_id;
  UPDATE app.maps
  SET current_version_id = v_pub.version_id,
      next_node_id = greatest(next_node_id, coalesce(v_highest, -1) + 1),
      old_zones_acknowledged_at = CASE
        WHEN old_zones_acknowledged_at IS NULL AND replaces_map_id IS NOT NULL
             AND v_pub.acknowledged ? 'oldZoneIds' THEN now()
        ELSE old_zones_acknowledged_at END
  WHERE id = v_pub.map_id;
  INSERT INTO app.site_map_periods (tenant_id, site_id, map_id, version_id, number, current_from)
  VALUES (v_pub.tenant_id, v_pub.site_id, v_pub.map_id, v_pub.version_id, v_number, now());
  PERFORM pg_notify('hf_live_site', jsonb_build_object(
    'v', 1, 'type', 'site.maps.changed', 'tenantId', v_pub.tenant_id, 'siteId', v_pub.site_id,
    'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text);

  UPDATE app.map_drafts
  SET document = coalesce(v_pub.document, document), base_version_id = v_pub.version_id,
      is_rollback = false, revision = revision + 1, state = 'editing', updated_at = now()
  WHERE map_id = v_pub.map_id AND state = 'publishing';
  UPDATE app.map_publishes
  SET state = 'committed', ended_at = now(), graph_bytes = NULL, rows = NULL, document = NULL
  WHERE id = v_pub.id;
  PERFORM app.audit_append('maps.publish.requested', 'succeeded', v_pub.requested_seq, 'map_publish', v_pub.id, -- audit-reviewed: F-15d the succeeded outcome of a map publish, unchanged (F-15a design §8)
    NULL, jsonb_build_object('site_id', v_pub.site_id, 'map_id', v_pub.map_id,
      'requested_by', v_pub.created_by, 'version_number', v_number));
  RETURN v_number;
END
$$;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
