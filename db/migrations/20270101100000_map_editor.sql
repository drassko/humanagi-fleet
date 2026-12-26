-- Map editor, editor and versions (F-15a, plan P1; design
-- docs/designs/F-15a-map-editor.md, Technical Plan §2–§12; F15a-D5 to D7, D12,
-- D15, D16, D18, D23, D24, R10).
--   columns       maps: the node-id counter, the replaced Map, the old-zones
--                 acknowledgement; map_versions: published origin, settings,
--                 findings, canonical hash; route_nodes: dock, z_source;
--                 route_edges: direction, cost_factor; map_imports: base
--                 version, re-map confirmation, unknown keys; map_grids:
--                 ground_key. Every one is added with a default or null, so no
--                 append-only row is updated (F15a-R10).
--   tables        map_version_extras, map_drafts, map_zones, map_notes,
--                 map_publishes, map_handovers, robot_reviews (forced RLS)
--   functions     map_editor_checks, map_publish_commit, map_publish_fail,
--                 map_handover_create, map_ids_reserve, map_draft_take,
--                 map_publishes_cleaned; map_import_commit and
--                 map_imports_sweep replaced
--   data step     each Map's counter; a ground-index grid (algorithm 3) per
--                 base, with its map.grid job, per tenant
-- migrate:up

SET LOCAL ROLE humanagi_owner;

-- Columns (Technical Plan §2) -------------------------------------------------
-- next_node_id: 1,000 until the data step sets it; inserts that omit it (test
-- fixtures, the measure script) keep working.
ALTER TABLE app.maps
  ADD COLUMN next_node_id integer NOT NULL DEFAULT 1000 CHECK (next_node_id >= 0),
  ADD COLUMN replaces_map_id uuid,
  ADD COLUMN old_zones_acknowledged_at timestamptz;
-- NOT VALID: validating would scan the table under forced row-level security;
-- the column is new and null everywhere, and every new row is checked.
ALTER TABLE app.maps ADD CONSTRAINT maps_replaces FOREIGN KEY (tenant_id, replaces_map_id)
  REFERENCES app.maps (tenant_id, id) NOT VALID;

ALTER TABLE app.map_versions
  ADD COLUMN draft_base_version_id uuid,
  ADD COLUMN settings jsonb NOT NULL DEFAULT '{"assumed_robot_speed_mps":0.5}'
    CHECK (jsonb_typeof(settings) = 'object'),
  ADD COLUMN findings jsonb CHECK (findings IS NULL OR jsonb_typeof(findings) = 'array'),
  ADD COLUMN graph_canonical_sha256 bytea
    CHECK (graph_canonical_sha256 IS NULL OR octet_length(graph_canonical_sha256) = 32);
ALTER TABLE app.map_versions ADD CONSTRAINT map_versions_draft_base FOREIGN KEY
  (tenant_id, draft_base_version_id) REFERENCES app.map_versions (tenant_id, id) NOT VALID;
ALTER TABLE app.map_versions DROP CONSTRAINT map_versions_origin_check;
ALTER TABLE app.map_versions ADD CONSTRAINT map_versions_origin_check
  CHECK (origin IN ('import', 'made_current', 'published'));

ALTER TABLE app.route_nodes
  ADD COLUMN dock boolean NOT NULL DEFAULT false,
  ADD COLUMN z_source text NOT NULL DEFAULT 'robot' CHECK (z_source IN ('robot', 'ground_index'));

ALTER TABLE app.route_edges
  ADD COLUMN direction text NOT NULL DEFAULT 'both' CHECK (direction IN ('both', 'a_to_b', 'b_to_a')),
  ADD COLUMN cost_factor real CHECK (cost_factor IS NULL OR cost_factor >= 1);

ALTER TABLE app.map_imports
  ADD COLUMN base_version_id uuid,
  ADD COLUMN remap_confirmed jsonb CHECK (remap_confirmed IS NULL OR jsonb_typeof(remap_confirmed) = 'object'),
  -- The uploaded file's unknown top-level keys, in order: [[key, value], …].
  ADD COLUMN extra_keys jsonb CHECK (extra_keys IS NULL OR jsonb_typeof(extra_keys) = 'array');

ALTER TABLE app.map_grids
  ADD COLUMN ground_key text CHECK (ground_key IS NULL OR length(ground_key) BETWEEN 1 AND 512);

-- Tables ----------------------------------------------------------------------
-- A version's unknown top-level keys, in order (F15a-D18, R10); insert-only.
CREATE TABLE app.map_version_extras (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  version_id uuid PRIMARY KEY,
  extra_keys jsonb NOT NULL CHECK (jsonb_typeof(extra_keys) = 'array'),
  UNIQUE (tenant_id, version_id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id)
);

-- The editable copy of a Map's current version (F15a-D24). Never deleted: a
-- discard resets it, a re-map closes it.
CREATE TABLE app.map_drafts (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  map_id uuid PRIMARY KEY,
  site_id uuid NOT NULL,
  base_version_id uuid NOT NULL,
  is_rollback boolean NOT NULL DEFAULT false,
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  holder_id uuid,
  fencing integer NOT NULL DEFAULT 0 CHECK (fencing >= 0),
  lease_expires_at timestamptz,
  state text NOT NULL DEFAULT 'editing' CHECK (state IN ('editing', 'publishing', 'closed')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, map_id),
  FOREIGN KEY (tenant_id, map_id) REFERENCES app.maps (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, base_version_id) REFERENCES app.map_versions (tenant_id, id),
  CONSTRAINT map_drafts_lease CHECK ((holder_id IS NULL) = (lease_expires_at IS NULL))
);
CREATE INDEX map_drafts_site ON app.map_drafts (tenant_id, site_id);

-- A version's walls, no-go and speed zones (F15a-D3, D17); append-only.
CREATE TABLE app.map_zones (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  version_id uuid NOT NULL,
  zone_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('wall', 'no_go', 'speed')),
  geometry public.geometry(Geometry, 0) NOT NULL,
  speed_limit_mps real CHECK (speed_limit_mps IS NULL OR speed_limit_mps > 0),
  z_min double precision,
  z_max double precision,
  name text CHECK (name IS NULL OR length(name) <= 200),
  PRIMARY KEY (tenant_id, version_id, zone_id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id),
  CONSTRAINT map_zones_shape CHECK (
    (kind = 'wall' AND public.GeometryType(geometry) = 'LINESTRING')
    OR (kind <> 'wall' AND public.GeometryType(geometry) = 'POLYGON')),
  CONSTRAINT map_zones_speed CHECK ((kind = 'speed') = (speed_limit_mps IS NOT NULL)),
  CONSTRAINT map_zones_band CHECK (z_min IS NULL OR z_max IS NULL OR z_min < z_max)
);

-- A version's notes; no robot effect; append-only.
CREATE TABLE app.map_notes (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  version_id uuid NOT NULL,
  note_id uuid NOT NULL,
  position public.geometry(Point, 0) NOT NULL,
  text text NOT NULL CHECK (length(text) BETWEEN 1 AND 2000),
  PRIMARY KEY (tenant_id, version_id, note_id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id)
);

-- One publish of a draft (Technical Plan §8), shaped like map_imports: the
-- api parks the generated file and rows; the map.publish job commits or fails it.
CREATE TABLE app.map_publishes (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  map_id uuid NOT NULL,
  draft_fencing integer NOT NULL CHECK (draft_fencing >= 0),
  base_version_id uuid NOT NULL,
  site_version_id uuid NOT NULL,
  -- generated up front (F15a-D10); the commit creates the version with this id
  version_id uuid NOT NULL,
  window_start integer NOT NULL CHECK (window_start >= 0),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'committed', 'failed')),
  graph_bytes bytea CHECK (graph_bytes IS NULL OR octet_length(graph_bytes) <= 4194304),
  rows jsonb CHECK (rows IS NULL OR jsonb_typeof(rows) = 'object'),
  document jsonb CHECK (document IS NULL OR jsonb_typeof(document) = 'object'),
  graph_sha256 bytea NOT NULL CHECK (octet_length(graph_sha256) = 32),
  graph_canonical_sha256 bytea NOT NULL CHECK (octet_length(graph_canonical_sha256) = 32),
  -- {"findings": [identity], "oldZoneIds": [uuid]}
  acknowledged jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(acknowledged) = 'object'),
  findings jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(findings) = 'array'),
  note text CHECK (note IS NULL OR length(note) <= 500),
  requested_seq bigint NOT NULL,
  job_id uuid,
  created_by uuid NOT NULL,
  correlation_id text NOT NULL CHECK (correlation_id ~ '^[A-Za-z0-9-]{1,64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  failure_reason text CHECK (failure_reason IS NULL OR failure_reason IN (
    'map_changed', 'map_not_current', 'no_ground', 'ground_index_missing', 'read_back_mismatch',
    'expired')),
  failure_detail jsonb,
  cleanup_pending text CHECK (cleanup_pending IS NULL OR length(cleanup_pending) BETWEEN 1 AND 512),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, version_id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, map_id) REFERENCES app.maps (tenant_id, id),
  FOREIGN KEY (tenant_id, base_version_id) REFERENCES app.map_versions (tenant_id, id),
  FOREIGN KEY (tenant_id, site_version_id) REFERENCES app.map_versions (tenant_id, id),
  CONSTRAINT map_publishes_ended CHECK ((ended_at IS NULL) = (state = 'queued')),
  CONSTRAINT map_publishes_failed CHECK ((failure_reason IS NOT NULL) = (state = 'failed'))
);
-- One queued publish per Map.
CREATE UNIQUE INDEX map_publishes_queued ON app.map_publishes (tenant_id, map_id) WHERE state = 'queued';
CREATE INDEX map_publishes_state ON app.map_publishes (tenant_id, state, created_at);
CREATE INDEX map_publishes_cleanup ON app.map_publishes (tenant_id) WHERE cleanup_pending IS NOT NULL;

-- Each file given to a robot, and each accepted robot review (F15a-D6, D7):
-- the robot's latest row is its base and its id window. Append-only.
CREATE TABLE app.map_handovers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  map_id uuid NOT NULL,
  version_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('export', 'review_accepted')),
  window_start integer NOT NULL CHECK (window_start >= 0),
  window_end integer NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, map_id) REFERENCES app.maps (tenant_id, id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id),
  CONSTRAINT map_handovers_window CHECK (window_end > window_start)
);
CREATE INDEX map_handovers_robot ON app.map_handovers (tenant_id, robot_id, created_at DESC);
CREATE INDEX map_handovers_version ON app.map_handovers (tenant_id, map_id, version_id);

-- A robot's changed graph file, to compare and accept onto the draft (F15a-D11).
CREATE TABLE app.robot_reviews (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  map_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  base_version_id uuid NOT NULL,
  base_source text NOT NULL CHECK (base_source IN ('stamp', 'handover', 'chosen')),
  graph_file_name text NOT NULL CHECK (graph_file_name ~ '^[A-Za-z0-9._-]{1,128}\.json$'),
  graph_bytes bytea CHECK (graph_bytes IS NULL OR octet_length(graph_bytes) <= 4194304),
  graph_sha256 bytea NOT NULL CHECK (octet_length(graph_sha256) = 32),
  summary jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(summary) = 'object'),
  state text NOT NULL DEFAULT 'proposed'
    CHECK (state IN ('proposed', 'accepted', 'dismissed', 'superseded', 'expired')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_by uuid,
  resolved_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, map_id) REFERENCES app.maps (tenant_id, id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id),
  FOREIGN KEY (tenant_id, base_version_id) REFERENCES app.map_versions (tenant_id, id),
  CONSTRAINT robot_reviews_resolved CHECK ((resolved_at IS NULL) = (state = 'proposed'))
);
CREATE INDEX robot_reviews_site ON app.robot_reviews (tenant_id, site_id, state);
CREATE INDEX robot_reviews_robot ON app.robot_reviews (tenant_id, robot_id, created_at DESC);
CREATE INDEX robot_reviews_state ON app.robot_reviews (tenant_id, state, created_at);

CREATE TRIGGER map_version_extras_append_only BEFORE UPDATE OR DELETE ON app.map_version_extras
  FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();
CREATE TRIGGER map_zones_append_only BEFORE UPDATE OR DELETE ON app.map_zones
  FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();
CREATE TRIGGER map_notes_append_only BEFORE UPDATE OR DELETE ON app.map_notes
  FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();
CREATE TRIGGER map_handovers_append_only BEFORE UPDATE OR DELETE ON app.map_handovers
  FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();

-- Row-level security: forced, so it binds the owner too.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['map_version_extras', 'map_drafts', 'map_zones', 'map_notes',
                           'map_publishes', 'map_handovers', 'robot_reviews'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON app.%I FOR ALL TO %s '
      'USING (tenant_id = (SELECT app.current_tenant())) '
      'WITH CHECK (tenant_id = (SELECT app.current_tenant()))', t,
      CASE WHEN t IN ('map_version_extras', 'map_drafts', 'map_zones', 'map_notes', 'map_publishes')
           THEN 'humanagi_tenant_rw, humanagi_owner, humanagi_worker_rw'
           ELSE 'humanagi_tenant_rw, humanagi_owner' END);
  END LOOP;
END
$$;

-- Grants (no role deletes from any new table) ---------------------------------
-- api: reads all; opens, saves and resets drafts; requests publishes; records
-- handovers and reviews. INSERT on map_version_extras serves make-current's
-- copy until P4 replaces make-current with rollback.
GRANT SELECT ON app.map_version_extras, app.map_drafts, app.map_zones, app.map_notes,
  app.map_publishes, app.map_handovers, app.robot_reviews TO humanagi_tenant_rw;
GRANT INSERT ON app.map_drafts, app.map_publishes, app.map_handovers, app.robot_reviews,
  app.map_version_extras TO humanagi_tenant_rw;
GRANT UPDATE (base_version_id, is_rollback, document, revision, holder_id, fencing, lease_expires_at,
  state, updated_at) ON app.map_drafts TO humanagi_tenant_rw;
GRANT UPDATE (state, resolved_by, resolved_at, summary, graph_bytes) ON app.robot_reviews
  TO humanagi_tenant_rw;

-- worker: the publish commit and fail, the import commit's re-map steps, the
-- grid job's ground index.
GRANT SELECT ON app.map_drafts, app.map_publishes, app.map_version_extras, app.map_zones,
  app.map_notes TO humanagi_worker_rw;
GRANT INSERT ON app.map_zones, app.map_notes, app.map_version_extras TO humanagi_worker_rw;
GRANT UPDATE (state, ended_at, failure_reason, failure_detail, cleanup_pending, graph_bytes, rows,
  document) ON app.map_publishes TO humanagi_worker_rw;
GRANT UPDATE (state, base_version_id, is_rollback, document, revision, holder_id, lease_expires_at,
  updated_at) ON app.map_drafts TO humanagi_worker_rw;
GRANT UPDATE (next_node_id, old_zones_acknowledged_at) ON app.maps TO humanagi_worker_rw;
GRANT UPDATE (ground_key) ON app.map_grids TO humanagi_worker_rw;

-- Functions -------------------------------------------------------------------

-- The editor's import checks (Technical Plan §12; plan item 1), run by the
-- import route at request time and by app.map_import_commit:
--   edits_present         the point cloud is the current Map's and that Map
--                         has a published version (P5 makes every same-cloud
--                         file use_robot_review);
--   remap_unconfirmed     a new point cloud while the current version has
--                         zones, notes or extra docks, with no confirmation;
--   remap_counts_changed  the confirmation names another Map or other counts.
-- p_remap: {mapId, zones, docks, notes}; docks counts extra docks, not node 0.
CREATE FUNCTION app.map_editor_checks(p_site uuid, p_pcd_sha256 bytea, p_remap jsonb)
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
    IF EXISTS (SELECT 1 FROM app.map_versions v WHERE v.map_id = v_map AND v.origin = 'published') THEN
      RETURN ARRAY['edits_present'];
    END IF;
    RETURN '{}';
  END IF;
  SELECT count(*) INTO v_zones FROM app.map_zones z WHERE z.version_id = v_version;
  SELECT count(*) INTO v_notes FROM app.map_notes n WHERE n.version_id = v_version;
  SELECT count(*) INTO v_docks FROM app.route_nodes n WHERE n.version_id = v_version AND n.dock;
  IF p_remap IS NULL THEN
    IF v_zones + v_notes + v_docks > 0 THEN
      RETURN ARRAY['remap_unconfirmed'];
    END IF;
    RETURN '{}';
  END IF;
  IF (p_remap ->> 'mapId') IS DISTINCT FROM v_map::text
     OR (p_remap ->> 'zones') IS DISTINCT FROM v_zones::text
     OR (p_remap ->> 'docks') IS DISTINCT FROM v_docks::text
     OR (p_remap ->> 'notes') IS DISTINCT FROM v_notes::text THEN
    RETURN ARRAY['remap_counts_changed'];
  END IF;
  RETURN '{}';
END
$$;
REVOKE ALL ON FUNCTION app.map_editor_checks(uuid, bytea, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.map_editor_checks(uuid, bytea, jsonb) TO humanagi_tenant_rw, humanagi_worker_rw;

-- A publish that ended without a version (Technical Plan §8 step 3): marks it
-- failed with its reason, leaves its planned object for the sweep to delete,
-- returns the draft to editing and writes the failed outcome row. Returns
-- false, changing nothing, when the publish has already ended. In the caller's
-- tenant context and transaction; the caller sets the audit actor.
CREATE FUNCTION app.map_publish_fail(p_publish uuid, p_reason text, p_detail jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_pub app.map_publishes%ROWTYPE;
BEGIN
  SELECT * INTO v_pub FROM app.map_publishes WHERE id = p_publish FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no map publish %', p_publish USING ERRCODE = 'P0002';
  END IF;
  IF v_pub.state <> 'queued' THEN
    RETURN false;
  END IF;
  UPDATE app.map_publishes
  SET state = 'failed', failure_reason = p_reason, failure_detail = p_detail, ended_at = now(),
      graph_bytes = NULL, rows = NULL, document = NULL,
      cleanup_pending = 't/' || v_pub.tenant_id || '/sites/' || v_pub.site_id || '/maps/' || v_pub.map_id
                        || '/graphs/' || v_pub.version_id || '.json'
  WHERE id = p_publish;
  UPDATE app.map_drafts SET state = 'editing', updated_at = now()
  WHERE map_id = v_pub.map_id AND state = 'publishing';
  PERFORM app.audit_append('maps.publish.requested', 'failed', v_pub.requested_seq, 'map_publish', v_pub.id, -- audit-reviewed: F-15a the failed outcome of a map publish, as the system (design §8)
    NULL, jsonb_build_object('site_id', v_pub.site_id, 'map_id', v_pub.map_id,
      'requested_by', v_pub.created_by, 'failure_reason', p_reason));
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION app.map_publish_fail(uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.map_publish_fail(uuid, text, jsonb) TO humanagi_worker_rw;

-- The commit of a publish (Technical Plan §8 step 2), called by the map.publish
-- job after it has stored and read back the graph file and checked the ground
-- index. In the caller's tenant context and transaction; the caller sets the
-- audit actor (the system). p_publish's rows: {nodes, edges, zones, notes,
-- header, settings, extra_keys, edge_settings} (§8 step 4). Returns the
-- version number, or NULL when the publish failed (already, or here because
-- the site moved on: map_changed, map_not_current).
CREATE FUNCTION app.map_publish_commit(p_publish uuid, p_graph_file_key text, p_grid_warnings jsonb)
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
  PERFORM app.audit_append('maps.publish.requested', 'succeeded', v_pub.requested_seq, 'map_publish', v_pub.id, -- audit-reviewed: F-15a the succeeded outcome of a map publish, as the system (design §8)
    NULL, jsonb_build_object('site_id', v_pub.site_id, 'map_id', v_pub.map_id,
      'requested_by', v_pub.created_by, 'version_number', v_number));
  RETURN v_number;
END
$$;
REVOKE ALL ON FUNCTION app.map_publish_commit(uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.map_publish_commit(uuid, text, jsonb) TO humanagi_worker_rw;

-- A handover row (Technical Plan §9). For an export, allocates the robot's id
-- window from the Map's counter under the Map's row lock; for an accepted
-- review, keeps the robot's current window (its latest handover on this Map,
-- or the version's reserved window when it has none). The api audits it.
CREATE FUNCTION app.map_handover_create(p_map_id uuid, p_version_id uuid, p_robot_id uuid, p_kind text)
RETURNS app.map_handovers
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_site uuid;
  v_start integer;
  v_end integer;
  v_row app.map_handovers%ROWTYPE;
BEGIN
  SELECT m.site_id INTO v_site FROM app.maps m WHERE m.id = p_map_id;
  IF v_site IS NULL THEN
    RAISE EXCEPTION 'no map %', p_map_id USING ERRCODE = 'P0002';
  END IF;
  IF p_kind = 'export' THEN
    UPDATE app.maps SET next_node_id = next_node_id + 1000 WHERE id = p_map_id
    RETURNING next_node_id - 1000 INTO v_start;
    v_end := v_start + 1000;
  ELSIF p_kind = 'review_accepted' THEN
    SELECT h.window_start, h.window_end INTO v_start, v_end FROM app.map_handovers h
    WHERE h.map_id = p_map_id AND h.robot_id = p_robot_id
    ORDER BY h.created_at DESC, h.id LIMIT 1;
    IF v_start IS NULL THEN
      SELECT coalesce((v.graph_header ->> 'next_node_id')::integer,
                      (SELECT max(n.node_id) + 1 FROM app.route_nodes n WHERE n.version_id = v.id), 0)
      INTO v_start FROM app.map_versions v WHERE v.id = p_version_id;
      v_end := v_start + 1000;
    END IF;
  ELSE
    RAISE EXCEPTION 'not a handover kind: %', p_kind USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.map_handovers (tenant_id, site_id, map_id, version_id, robot_id, kind, window_start,
                                 window_end, created_by)
  VALUES (app.current_tenant(), v_site, p_map_id, p_version_id, p_robot_id, p_kind, v_start, v_end,
          app.current_person())
  RETURNING * INTO v_row;
  RETURN v_row;
END
$$;
REVOKE ALL ON FUNCTION app.map_handover_create(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.map_handover_create(uuid, uuid, uuid, text) TO humanagi_tenant_rw;

-- Reserves p_count new node ids (1 to 1,000) from the Map's counter, which only
-- grows (F15a-D6). Returns the first.
CREATE FUNCTION app.map_ids_reserve(p_map_id uuid, p_count integer) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_first integer;
BEGIN
  IF p_count IS NULL OR p_count NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'reserve 1 to 1000 ids' USING ERRCODE = '22023';
  END IF;
  UPDATE app.maps SET next_node_id = next_node_id + p_count WHERE id = p_map_id
  RETURNING next_node_id - p_count INTO v_first;
  IF v_first IS NULL THEN
    RAISE EXCEPTION 'no map %', p_map_id USING ERRCODE = 'P0002';
  END IF;
  RETURN v_first;
END
$$;
REVOKE ALL ON FUNCTION app.map_ids_reserve(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.map_ids_reserve(uuid, integer) TO humanagi_tenant_rw;

-- Takes the draft's lease for p_person (Technical Plan §3): the fencing number
-- goes up, so the previous holder's saves are refused. The api checks that the
-- lease has expired or that the person is a tenant admin.
CREATE FUNCTION app.map_draft_take(p_map_id uuid, p_person uuid) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_fencing integer;
BEGIN
  UPDATE app.map_drafts
  SET holder_id = p_person, fencing = fencing + 1, lease_expires_at = now() + interval '2 minutes',
      updated_at = now()
  WHERE map_id = p_map_id AND state <> 'closed'
  RETURNING fencing INTO v_fencing;
  IF v_fencing IS NULL THEN
    RAISE EXCEPTION 'no open draft for map %', p_map_id USING ERRCODE = 'P0002';
  END IF;
  RETURN v_fencing;
END
$$;
REVOKE ALL ON FUNCTION app.map_draft_take(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.map_draft_take(uuid, uuid) TO humanagi_tenant_rw;

-- The import commit: F-14a's body (20261230100000_live_map.sql), plus
-- (plan item 1): the compare-and-swap on the site's current version
-- (map_changed), the editor checks, the new Map's replaces_map_id and counter,
-- closing the replaced Map's draft, and the version's unknown keys.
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
  RETURN v_number;
END
$$;

-- The imports sweep: 20261229100000_maps_drift_fixes.sql's body, plus (F-15a,
-- plan item 1) publishes still queued 15 minutes after their request fail as
-- expired, every publish object still to delete is returned in
-- "publish_cleanup" ({tenant_id, publish_id, key}), and reviews still proposed
-- after 30 days expire.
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
  v_publishes_failed integer := 0;
  v_cleanup jsonb := '[]'::jsonb;
  v_publish_cleanup jsonb := '[]'::jsonb;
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

    -- F-15a: a publish whose job never committed or failed it (Technical Plan §8 step 3).
    FOR r IN
      SELECT p.id, p.correlation_id FROM app.map_publishes p
      WHERE p.tenant_id = t.id AND p.state = 'queued' AND p.created_at < now() - interval '15 minutes'
      ORDER BY p.created_at
    LOOP
      PERFORM pg_catalog.set_config('app.request_id', r.correlation_id, true);
      IF app.map_publish_fail(r.id, 'expired', NULL) THEN
        v_publishes_failed := v_publishes_failed + 1;
      END IF;
    END LOOP;
    SELECT v_publish_cleanup || coalesce(jsonb_agg(jsonb_build_object(
             'tenant_id', c.tenant_id, 'publish_id', c.id, 'key', c.cleanup_pending)), '[]'::jsonb)
    INTO v_publish_cleanup
    FROM (SELECT p.tenant_id, p.id, p.cleanup_pending FROM app.map_publishes p
          WHERE p.tenant_id = t.id AND p.cleanup_pending IS NOT NULL
          ORDER BY p.ended_at LIMIT greatest(0, 500 - jsonb_array_length(v_publish_cleanup))) c;
    UPDATE app.robot_reviews SET state = 'expired', graph_bytes = NULL, resolved_at = now()
    WHERE tenant_id = t.id AND state = 'proposed' AND created_at < now() - interval '30 days';
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved[1], ''), true);
  PERFORM pg_catalog.set_config('app.request_id', coalesce(v_saved[2], ''), true);
  PERFORM pg_catalog.set_config('app.actor_kind', coalesce(v_saved[3], ''), true);
  PERFORM pg_catalog.set_config('app.actor_id', coalesce(v_saved[4], ''), true);
  PERFORM pg_catalog.set_config('app.on_behalf_of', coalesce(v_saved[5], ''), true);
  PERFORM pg_catalog.set_config('app.person_id', coalesce(v_saved[6], ''), true);
  RETURN jsonb_build_object('cleanup', v_cleanup, 'ended', v_ended,
                            'expired', v_expired, 'failed', v_failed,
                            'publish_cleanup', v_publish_cleanup, 'publishes_failed', v_publishes_failed);
END
$$;

-- After the sweep has deleted publish objects: clears their cleanup_pending,
-- only where it still names the deleted key. Returns how many were cleared.
CREATE FUNCTION app.map_publishes_cleaned(p_done jsonb) RETURNS integer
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
    RAISE EXCEPTION 'expected an array of {tenant_id, publish_id, key}' USING ERRCODE = '22023';
  END IF;
  FOR d IN SELECT x.tenant_id, x.publish_id, x.key
           FROM jsonb_to_recordset(p_done) AS x(tenant_id uuid, publish_id uuid, key text)
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', d.tenant_id::text, true);
    UPDATE app.map_publishes SET cleanup_pending = NULL
    WHERE tenant_id = d.tenant_id AND id = d.publish_id AND cleanup_pending = d.key;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_count := v_count + v_n;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
  RETURN v_count;
END
$$;
REVOKE ALL ON FUNCTION app.map_publishes_cleaned(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.map_publishes_cleaned(jsonb) TO humanagi_worker;

RESET ROLE;

-- data step, run as the migration login (as 20261230100000_live_map.sql's),
-- per tenant with the tenant and request settings app.job_enqueue needs:
--   - each Map's counter: 1,000 above the highest id and next_node_id any of
--     its versions holds (Technical Plan §16);
--   - each base gets a grid at algorithm version 3 (the ground index, F15a-D23)
--     and its map.grid job, as import_job.py enqueues it.
DO $$
DECLARE
  t uuid;
  g record;
BEGIN
  FOR t IN SELECT DISTINCT m.tenant_id FROM app.maps m ORDER BY 1
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
    PERFORM pg_catalog.set_config('app.request_id', 'migration-20270101100000', true);
    UPDATE app.maps m
    SET next_node_id = 1000 + greatest(
      coalesce((SELECT max(n.node_id) + 1 FROM app.route_nodes n
                JOIN app.map_versions v ON v.id = n.version_id WHERE v.map_id = m.id), 0),
      coalesce((SELECT max((v.graph_header ->> 'next_node_id')::integer) FROM app.map_versions v
                WHERE v.map_id = m.id), 0))
    WHERE m.tenant_id = t;
    FOR g IN
      INSERT INTO app.map_grids (tenant_id, base_id, algo_version)
      SELECT b.tenant_id, b.id, 3 FROM app.map_bases b WHERE b.tenant_id = t
      ON CONFLICT DO NOTHING
      RETURNING id
    LOOP
      PERFORM app.job_enqueue('map.grid', jsonb_build_object('gridId', g.id),
                              jsonb_build_object('uniqueKey', 'map-grid:' || g.id));
    END LOOP;
  END LOOP;
END
$$;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
