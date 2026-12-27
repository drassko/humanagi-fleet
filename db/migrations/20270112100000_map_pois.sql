-- F-15b points of interest (docs/designs/F-15b-points-of-interest.md, plan item 1).
--   tables        map_pois (one row per POI per version; append-only),
--                 poi_links (one row per verified capture; insert-only); forced RLS
--   functions     map_publish_commit (inserts placements; refuses a poi_id of another site),
--                 map_editor_checks (the re-map gate counts POIs), poi_link_sweep (the linking sweep)
--   index         captures (tenant_id, verified_at) for verified captures, for the sweep
-- migrate:up

SET LOCAL ROLE humanagi_owner;

-- A POI as it stands in one version (TP §2). One POI per node (F15b-R3): dropping
-- map_pois_node allows several.
CREATE TABLE app.map_pois (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  version_id uuid NOT NULL,
  poi_id uuid NOT NULL,
  site_id uuid NOT NULL,
  node_id integer NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  sensor_platform_type_id text CHECK (sensor_platform_type_id IS NULL OR length(sensor_platform_type_id) BETWEEN 1 AND 128),
  sensor_platform_type_major integer CHECK (sensor_platform_type_major IS NULL OR sensor_platform_type_major >= 0),
  aim jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(aim) = 'array' AND jsonb_array_length(aim) <= 8),
  PRIMARY KEY (tenant_id, version_id, poi_id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id),
  FOREIGN KEY (tenant_id, version_id, node_id) REFERENCES app.route_nodes (tenant_id, version_id, node_id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  CONSTRAINT map_pois_type CHECK ((sensor_platform_type_id IS NULL) = (sensor_platform_type_major IS NULL)),
  CONSTRAINT map_pois_aim_type CHECK (sensor_platform_type_id IS NOT NULL OR aim = '[]'::jsonb)
);
CREATE UNIQUE INDEX map_pois_node ON app.map_pois (tenant_id, version_id, node_id);
CREATE UNIQUE INDEX map_pois_name ON app.map_pois (tenant_id, version_id, lower(name));
CREATE INDEX map_pois_identity ON app.map_pois (tenant_id, poi_id);
CREATE TRIGGER map_pois_append_only BEFORE UPDATE OR DELETE ON app.map_pois
  FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();

-- A verified capture's POI, or why it has none (TP §7). Written once by poi_link_sweep.
CREATE TABLE app.poi_links (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  capture_id uuid NOT NULL,
  site_id uuid NOT NULL,
  poi_id uuid,
  version_id uuid,
  method text NOT NULL CHECK (method IN ('poi_id', 'node_given', 'node_current_then', 'none')),
  reason text CHECK (reason IS NULL OR reason IN (
    'poi_unknown', 'graph_mismatch', 'no_poi_at_node', 'no_node_named', 'name_repeated', 'no_poi_ref',
    'no_version')),
  reason_detail jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(reason_detail) = 'object'),
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, capture_id),
  FOREIGN KEY (tenant_id, capture_id) REFERENCES app.captures (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id),
  CONSTRAINT poi_links_outcome CHECK ((poi_id IS NULL) = (reason IS NOT NULL)),
  CONSTRAINT poi_links_version CHECK (
    (version_id IS NULL) = (reason IS NOT NULL AND reason IN ('poi_unknown', 'no_poi_ref', 'no_version')))
);
CREATE INDEX poi_links_poi ON app.poi_links (tenant_id, poi_id);
CREATE TRIGGER poi_links_append_only BEFORE UPDATE OR DELETE ON app.poi_links
  FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();

ALTER TABLE app.map_pois ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.map_pois FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.map_pois FOR ALL TO humanagi_tenant_rw, humanagi_owner, humanagi_worker_rw
  USING (tenant_id = (SELECT app.current_tenant())) WITH CHECK (tenant_id = (SELECT app.current_tenant()));
ALTER TABLE app.poi_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.poi_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.poi_links FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant())) WITH CHECK (tenant_id = (SELECT app.current_tenant()));

GRANT SELECT ON app.map_pois, app.poi_links TO humanagi_tenant_rw;
GRANT SELECT, INSERT ON app.map_pois TO humanagi_worker_rw;

CREATE INDEX captures_verified ON app.captures (tenant_id, verified_at) WHERE state = 'verified';

-- A publish's failure reasons gain poi_other_site (TP §6).
ALTER TABLE app.map_publishes DROP CONSTRAINT map_publishes_failure_reason_check;
ALTER TABLE app.map_publishes ADD CONSTRAINT map_publishes_failure_reason_check CHECK (
  failure_reason IS NULL OR failure_reason IN (
    'map_changed', 'map_not_current', 'no_ground', 'ground_index_missing', 'read_back_mismatch',
    'expired', 'poi_other_site'));

-- The publish commit (base: 20270101100000_map_editor.sql) inserts the placements and
-- refuses a poi_id already placed on another site, before anything is written.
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
  INSERT INTO app.map_pois (tenant_id, version_id, poi_id, site_id, node_id, name, sensor_platform_type_id,
                            sensor_platform_type_major, aim)
  SELECT v_pub.tenant_id, v_pub.version_id, p.poi_id, v_pub.site_id, p.node_id, p.name,
         p.sensor_platform_type_id, p.sensor_platform_type_major, coalesce(p.aim, '[]')
  FROM jsonb_to_recordset(coalesce(v_pub.rows -> 'pois', '[]')) AS p(
    poi_id uuid, node_id integer, name text, sensor_platform_type_id text,
    sensor_platform_type_major integer, aim jsonb);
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
  PERFORM app.audit_append('maps.publish.requested', 'succeeded', v_pub.requested_seq, 'map_publish', v_pub.id, -- audit-reviewed: F-15b the succeeded outcome of a map publish, unchanged (F-15a design §8)
    NULL, jsonb_build_object('site_id', v_pub.site_id, 'map_id', v_pub.map_id,
      'requested_by', v_pub.created_by, 'version_number', v_number));
  RETURN v_number;
END
$$;
-- The re-map gate counts POIs (TP §6; base: 20270108100000_map_robot_reviews.sql). A
-- confirmation without a POI count, while the version has POIs, is unconfirmed.
CREATE OR REPLACE FUNCTION app.map_editor_checks(p_site uuid, p_pcd_sha256 bytea, p_remap jsonb)
RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_map uuid;
  v_version uuid;
  v_sha bytea;
  v_zones integer;
  v_docks integer;
  v_notes integer;
  v_pois integer;
BEGIN
  SELECT m.id, m.current_version_id, b.sha256 INTO v_map, v_version, v_sha
  FROM app.site_maps s
  JOIN app.maps m ON m.id = s.current_map_id
  JOIN app.map_versions v ON v.id = m.current_version_id
  JOIN app.map_bases b ON b.id = v.base_id
  WHERE s.site_id = p_site;
  IF v_map IS NULL OR p_pcd_sha256 IS NULL THEN
    RETURN '{}';
  END IF;
  IF v_sha = p_pcd_sha256 THEN
    RETURN ARRAY['use_robot_review'];
  END IF;
  SELECT count(*) INTO v_zones FROM app.map_zones z WHERE z.version_id = v_version;
  SELECT count(*) INTO v_notes FROM app.map_notes n WHERE n.version_id = v_version;
  SELECT count(*) INTO v_docks FROM app.route_nodes n WHERE n.version_id = v_version AND n.dock;
  SELECT count(*) INTO v_pois FROM app.map_pois p WHERE p.version_id = v_version;
  IF p_remap IS NULL THEN
    IF v_zones + v_notes + v_docks + v_pois > 0 THEN
      RETURN ARRAY['remap_unconfirmed'];
    END IF;
    RETURN '{}';
  END IF;
  IF v_pois > 0 AND NOT (p_remap ? 'pois') THEN
    RETURN ARRAY['remap_unconfirmed'];
  END IF;
  IF (p_remap ->> 'mapId') IS DISTINCT FROM v_map::text
     OR (p_remap ->> 'zones') IS DISTINCT FROM v_zones::text
     OR (p_remap ->> 'docks') IS DISTINCT FROM v_docks::text
     OR (p_remap ->> 'notes') IS DISTINCT FROM v_notes::text
     OR ((p_remap ? 'pois') AND (p_remap ->> 'pois') IS DISTINCT FROM v_pois::text) THEN
    RETURN ARRAY['remap_counts_changed'];
  END IF;
  RETURN '{}';
END
$$;

-- Links verified captures to POIs (TP §7): for each tenant, at most p_limit captures without a
-- link, oldest first, each classified by regular expression before any cast and resolved by
-- the rules in order. Runs as the schema owner under each tenant, as map_imports_sweep does.
CREATE FUNCTION app.poi_link_sweep(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text[] := ARRAY[
    pg_catalog.current_setting('app.tenant_id', true), pg_catalog.current_setting('app.request_id', true),
    pg_catalog.current_setting('app.actor_kind', true), pg_catalog.current_setting('app.actor_id', true),
    pg_catalog.current_setting('app.on_behalf_of', true), pg_catalog.current_setting('app.person_id', true)];
  t record;
  c record;
  v_linked jsonb := '{}';
  v_unmatched jsonb := '{}';
  v_poi uuid;
  v_version uuid;
  v_number integer;
  v_method text;
  v_reason text;
  v_detail jsonb;
  v_match text[];
  v_node integer;
  v_graph text;
  v_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100000 THEN
    RAISE EXCEPTION 'the sweep links 1 to 100000 captures per tenant' USING ERRCODE = '22023';
  END IF;
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('humanagi.maps.poi-link-sweep', 0)) THEN
    RETURN '{"skipped": true}'::jsonb;
  END IF;
  PERFORM pg_catalog.set_config('app.request_id', 'poi-link-sweep', true);
  PERFORM pg_catalog.set_config('app.actor_kind', 'system', true);
  PERFORM pg_catalog.set_config('app.actor_id', '', true);
  PERFORM pg_catalog.set_config('app.on_behalf_of', '', true);
  PERFORM pg_catalog.set_config('app.person_id', '', true);
  FOR t IN SELECT x.id FROM app.tenants x ORDER BY x.id
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t.id::text, true);
    FOR c IN
      SELECT k.id, k.robot_id, k.captured_at, k.poi_ref, r.site_id
      FROM app.captures k
      JOIN app.mission_runs r ON r.id = k.run_id
      WHERE k.state = 'verified'
        AND NOT EXISTS (SELECT 1 FROM app.poi_links l WHERE l.capture_id = k.id)
      ORDER BY k.verified_at, k.id
      LIMIT p_limit
    LOOP
      v_poi := NULL; v_version := NULL; v_number := NULL; v_reason := NULL; v_detail := '{}';
      IF c.poi_ref IS NULL THEN
        v_method := 'none'; v_reason := 'no_poi_ref';
      ELSIF c.poi_ref ~ '^poi:[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$' THEN
        v_method := 'poi_id';
        SELECT p.poi_id, p.version_id INTO v_poi, v_version
        FROM app.map_pois p JOIN app.map_versions v ON v.id = p.version_id
        WHERE p.poi_id = substr(c.poi_ref, 5)::uuid AND p.site_id = c.site_id
        ORDER BY v.number DESC LIMIT 1;
        IF v_poi IS NULL THEN
          v_reason := 'poi_unknown';
        END IF;
      ELSE
        -- The version: the newest handover to this robot at this site before the capture,
        -- else the site's version current at the capture's time; never the current one.
        SELECT h.version_id INTO v_version FROM app.map_handovers h
        WHERE h.robot_id = c.robot_id AND h.site_id = c.site_id AND h.created_at <= c.captured_at
        ORDER BY h.created_at DESC, h.id LIMIT 1;
        IF v_version IS NOT NULL THEN
          v_method := 'node_given';
        ELSE
          SELECT p.version_id INTO v_version FROM app.site_map_periods p
          WHERE p.site_id = c.site_id AND p.current_from <= c.captured_at
          ORDER BY p.current_from DESC, p.number DESC LIMIT 1;
          v_method := CASE WHEN v_version IS NULL THEN 'none' ELSE 'node_current_then' END;
        END IF;
        IF v_version IS NULL THEN
          v_reason := 'no_version';
        ELSE
          SELECT v.number INTO v_number FROM app.map_versions v WHERE v.id = v_version;
          v_match := regexp_match(c.poi_ref, '^node:(?:(.+):)?([0-9]{1,9})$');
          IF v_match IS NOT NULL THEN
            v_node := v_match[2]::integer;
            v_graph := v_match[1];
            IF v_graph IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM app.map_versions v JOIN app.maps m ON m.id = v.map_id
              WHERE v.id = v_version AND m.robot_graph_id IS NOT NULL
                AND lower(m.robot_graph_id::text) = lower(v_graph)) THEN
              v_reason := 'graph_mismatch';
            ELSE
              SELECT p.poi_id INTO v_poi FROM app.map_pois p
              WHERE p.version_id = v_version AND p.node_id = v_node;
              IF v_poi IS NULL THEN
                v_reason := 'no_poi_at_node';
                v_detail := jsonb_build_object('n', v_node, 'v', v_number);
              END IF;
            END IF;
          ELSE
            SELECT count(*), min(n.node_id) INTO v_count, v_node FROM app.route_nodes n
            WHERE n.version_id = v_version AND lower(n.name) = lower(c.poi_ref);
            IF v_count = 0 THEN
              v_reason := 'no_node_named';
              v_detail := jsonb_build_object('label', c.poi_ref, 'v', v_number);
            ELSIF v_count > 1 THEN
              v_reason := 'name_repeated';
              v_detail := jsonb_build_object('label', c.poi_ref, 'v', v_number);
            ELSE
              SELECT p.poi_id INTO v_poi FROM app.map_pois p
              WHERE p.version_id = v_version AND p.node_id = v_node;
              IF v_poi IS NULL THEN
                v_reason := 'no_poi_at_node';
                v_detail := jsonb_build_object('n', v_node, 'v', v_number);
              END IF;
            END IF;
          END IF;
        END IF;
      END IF;
      IF v_reason IN ('poi_unknown', 'no_poi_ref', 'no_version') THEN
        v_version := NULL;
      END IF;
      INSERT INTO app.poi_links (tenant_id, capture_id, site_id, poi_id, version_id, method, reason,
                                 reason_detail)
      VALUES (t.id, c.id, c.site_id, v_poi, v_version, v_method, v_reason, v_detail);
      IF v_reason IS NULL THEN
        v_linked := jsonb_set(v_linked, ARRAY[v_method], to_jsonb(coalesce((v_linked ->> v_method)::integer, 0) + 1));
      ELSE
        v_unmatched := jsonb_set(v_unmatched, ARRAY[v_reason], to_jsonb(coalesce((v_unmatched ->> v_reason)::integer, 0) + 1));
      END IF;
    END LOOP;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved[1], ''), true);
  PERFORM pg_catalog.set_config('app.request_id', coalesce(v_saved[2], ''), true);
  PERFORM pg_catalog.set_config('app.actor_kind', coalesce(v_saved[3], ''), true);
  PERFORM pg_catalog.set_config('app.actor_id', coalesce(v_saved[4], ''), true);
  PERFORM pg_catalog.set_config('app.on_behalf_of', coalesce(v_saved[5], ''), true);
  PERFORM pg_catalog.set_config('app.person_id', coalesce(v_saved[6], ''), true);
  RETURN jsonb_build_object('linked', v_linked, 'unmatched', v_unmatched);
END
$$;
REVOKE ALL ON FUNCTION app.poi_link_sweep(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.poi_link_sweep(integer) TO humanagi_worker;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
