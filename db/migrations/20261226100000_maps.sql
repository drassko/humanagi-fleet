-- Maps (F-13, plan P2; design docs/designs/F-13-map-upload.md §2–§5; ADR-0047,
-- ADR-0049). Eight tenant tables under forced row-level security:
--   site_maps    one row per site: its current Map and its version counter
--   maps         one coordinate frame: the robot's map and graph ids, its
--                current version, what replaced it
--   map_bases    a Map's point cloud as uploaded (append-only)
--   map_versions one state of a Map's route graph, numbered per site (append-only)
--   route_nodes  a version's nodes, with the robot's ids (append-only)
--   route_edges  a version's undirected edges, with the effective blind and
--                speed (append-only)
--   map_imports  one row per import attempt
--   map_grids    a base's derived display grid (trust 'display', ADR-0049)
-- Two functions: app.map_site_checks (the site checks of §3, for api, make-
-- current and the commit) and app.map_import_commit (§2 step 5.3, called by the
-- worker from P4; granted to no runtime role here). The worker's grants and
-- policy roles come in a later migration, after F-20a creates its roles.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

CREATE TABLE app.maps (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  robot_map_id uuid,
  robot_map_name text CHECK (robot_map_name IS NULL OR length(robot_map_name) <= 200),
  robot_graph_id uuid,
  robot_graph_name text CHECK (robot_graph_name IS NULL OR length(robot_graph_name) <= 200),
  current_version_id uuid,
  replaced_by_map_id uuid,
  replaced_at timestamptz,
  import_id uuid NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, replaced_by_map_id) REFERENCES app.maps (tenant_id, id),
  CONSTRAINT maps_replaced CHECK ((replaced_by_map_id IS NULL) = (replaced_at IS NULL))
);
CREATE INDEX maps_site ON app.maps (tenant_id, site_id);
CREATE INDEX maps_robot_map ON app.maps (tenant_id, robot_map_id) WHERE robot_map_id IS NOT NULL;

CREATE TABLE app.site_maps (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  current_map_id uuid,
  next_version integer NOT NULL DEFAULT 1 CHECK (next_version >= 1),
  PRIMARY KEY (tenant_id, site_id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, current_map_id) REFERENCES app.maps (tenant_id, id)
    DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE app.map_bases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  map_id uuid NOT NULL,
  object_key text NOT NULL CHECK (length(object_key) BETWEEN 1 AND 512),
  file_name text NOT NULL CHECK (file_name ~ '^[A-Za-z0-9._-]{1,128}\.pcd$'),
  size bigint NOT NULL CHECK (size > 0),
  sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
  point_count integer NOT NULL CHECK (point_count > 0),
  bounds jsonb NOT NULL CHECK (jsonb_typeof(bounds) = 'object'),
  pcd_header jsonb NOT NULL CHECK (jsonb_typeof(pcd_header) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, map_id, sha256),
  FOREIGN KEY (tenant_id, map_id) REFERENCES app.maps (tenant_id, id)
);
CREATE INDEX map_bases_sha ON app.map_bases (tenant_id, sha256);

CREATE TABLE app.map_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  map_id uuid NOT NULL,
  base_id uuid NOT NULL,
  number integer NOT NULL CHECK (number >= 1),
  origin text NOT NULL CHECK (origin IN ('import', 'made_current')),
  made_current_from integer CHECK (made_current_from IS NULL OR made_current_from >= 1),
  graph_file_name text NOT NULL CHECK (graph_file_name ~ '^[A-Za-z0-9._-]{1,128}\.json$'),
  graph_file_key text NOT NULL CHECK (length(graph_file_key) BETWEEN 1 AND 512),
  graph_file_sha256 bytea NOT NULL CHECK (octet_length(graph_file_sha256) = 32),
  graph_header jsonb NOT NULL CHECK (jsonb_typeof(graph_header) = 'object'),
  edge_settings jsonb,
  warnings jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(warnings) = 'array'),
  note text CHECK (note IS NULL OR length(note) <= 500),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, site_id, number),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, map_id) REFERENCES app.maps (tenant_id, id),
  FOREIGN KEY (tenant_id, base_id) REFERENCES app.map_bases (tenant_id, id),
  CONSTRAINT map_versions_origin CHECK ((origin = 'made_current') = (made_current_from IS NOT NULL))
);
CREATE INDEX map_versions_map ON app.map_versions (tenant_id, map_id, number);

ALTER TABLE app.maps ADD FOREIGN KEY (tenant_id, current_version_id)
  REFERENCES app.map_versions (tenant_id, id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE app.route_nodes (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  version_id uuid NOT NULL,
  node_id integer NOT NULL CHECK (node_id >= 0),
  name text CHECK (name IS NULL OR length(name) <= 200),
  position public.geometry(PointZ, 0) NOT NULL,
  q_w double precision NOT NULL,
  q_x double precision NOT NULL,
  q_y double precision NOT NULL,
  q_z double precision NOT NULL,
  neighbors integer[] NOT NULL,
  heading double precision GENERATED ALWAYS AS
    (atan2(2 * (q_w * q_z + q_x * q_y), 1 - 2 * (q_y * q_y + q_z * q_z))) STORED,
  PRIMARY KEY (tenant_id, version_id, node_id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id)
);

CREATE TABLE app.route_edges (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  version_id uuid NOT NULL,
  node_a integer NOT NULL,
  node_b integer NOT NULL,
  length_m double precision NOT NULL CHECK (length_m >= 0),
  blind boolean NOT NULL DEFAULT false,
  speed real CHECK (speed IS NULL OR speed BETWEEN 0.1 AND 1.0),
  PRIMARY KEY (tenant_id, version_id, node_a, node_b),
  CHECK (node_a < node_b),
  FOREIGN KEY (tenant_id, version_id, node_a) REFERENCES app.route_nodes (tenant_id, version_id, node_id),
  FOREIGN KEY (tenant_id, version_id, node_b) REFERENCES app.route_nodes (tenant_id, version_id, node_id)
);

CREATE TABLE app.map_imports (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  -- The Map this import adds to or creates: no FK, it may not exist yet;
  -- app.map_import_commit checks it.
  map_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'awaiting_upload'
    CHECK (state IN ('awaiting_upload', 'verifying', 'committed', 'failed', 'cancelled', 'expired')),
  pcd_file_name text NOT NULL CHECK (pcd_file_name ~ '^[A-Za-z0-9._-]{1,128}\.pcd$'),
  pcd_size bigint NOT NULL CHECK (pcd_size > 0),
  pcd_sha256 bytea NOT NULL CHECK (octet_length(pcd_sha256) = 32),
  pcd_points integer NOT NULL CHECK (pcd_points > 0),
  -- null when the import reuses the current Map's base (no upload)
  incoming_key text CHECK (incoming_key IS NULL OR length(incoming_key) BETWEEN 1 AND 512),
  graph_file_name text NOT NULL CHECK (graph_file_name ~ '^[A-Za-z0-9._-]{1,128}\.json$'),
  graph_bytes bytea CHECK (graph_bytes IS NULL OR octet_length(graph_bytes) <= 4194304),
  graph_sha256 bytea NOT NULL CHECK (octet_length(graph_sha256) = 32),
  graph_header jsonb NOT NULL CHECK (jsonb_typeof(graph_header) = 'object'),
  edge_settings jsonb,
  route_rows jsonb CHECK (route_rows IS NULL OR jsonb_typeof(route_rows) = 'object'),
  warnings jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(warnings) = 'array'),
  frame_params jsonb,
  requested_seq bigint NOT NULL,
  failure_reason text CHECK (failure_reason IS NULL OR failure_reason ~ '^[a-z_]{1,40}$'),
  failure_detail jsonb,
  version_id uuid,
  created_by uuid NOT NULL,
  correlation_id text NOT NULL CHECK (correlation_id ~ '^[A-Za-z0-9-]{1,64}$'),
  link_signed_at timestamptz,
  uploaded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id),
  CONSTRAINT map_imports_ended CHECK ((ended_at IS NULL) = (state IN ('awaiting_upload', 'verifying'))),
  CONSTRAINT map_imports_failed CHECK ((failure_reason IS NOT NULL) = (state IN ('failed', 'expired'))),
  CONSTRAINT map_imports_committed CHECK ((version_id IS NOT NULL) = (state = 'committed'))
);
-- One import in flight per site (§2).
CREATE UNIQUE INDEX map_imports_in_flight ON app.map_imports (tenant_id, site_id)
  WHERE state IN ('awaiting_upload', 'verifying');
CREATE INDEX map_imports_state ON app.map_imports (tenant_id, state, created_at);

CREATE TABLE app.map_grids (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  base_id uuid NOT NULL,
  trust text NOT NULL DEFAULT 'display' CHECK (trust = 'display'),
  algo_version integer NOT NULL CHECK (algo_version >= 1),
  params jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(params) = 'object'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'failed')),
  object_key text CHECK (object_key IS NULL OR length(object_key) BETWEEN 1 AND 512),
  width integer CHECK (width IS NULL OR width BETWEEN 1 AND 8192),
  height integer CHECK (height IS NULL OR height BETWEEN 1 AND 8192),
  resolution_m double precision CHECK (resolution_m IS NULL OR resolution_m > 0),
  origin_x double precision,
  origin_y double precision,
  counts jsonb,
  warnings jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(warnings) = 'array'),
  failure_reason text CHECK (failure_reason IS NULL OR failure_reason ~ '^[a-z_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, base_id, algo_version),
  FOREIGN KEY (tenant_id, base_id) REFERENCES app.map_bases (tenant_id, id),
  CONSTRAINT map_grids_ready CHECK (
    state <> 'ready' OR (object_key IS NOT NULL AND width IS NOT NULL AND height IS NOT NULL
                         AND resolution_m IS NOT NULL AND origin_x IS NOT NULL AND origin_y IS NOT NULL)),
  CONSTRAINT map_grids_failed CHECK ((failure_reason IS NOT NULL) = (state = 'failed'))
);

-- Append-only (§4): bases, versions and their route graphs never change.
CREATE FUNCTION app.maps_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% rows never change', TG_TABLE_NAME USING ERRCODE = 'P0001', HINT = 'humanagi:immutable';
END
$$;
REVOKE ALL ON FUNCTION app.maps_append_only() FROM PUBLIC;
CREATE TRIGGER map_bases_append_only BEFORE UPDATE OR DELETE ON app.map_bases
  FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();
CREATE TRIGGER map_versions_append_only BEFORE UPDATE OR DELETE ON app.map_versions
  FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();
CREATE TRIGGER route_nodes_append_only BEFORE UPDATE OR DELETE ON app.route_nodes
  FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();
CREATE TRIGGER route_edges_append_only BEFORE UPDATE OR DELETE ON app.route_edges
  FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();

-- Row-level security: forced, so it binds the owner too.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['site_maps', 'maps', 'map_bases', 'map_versions', 'route_nodes',
                           'route_edges', 'map_imports', 'map_grids'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON app.%I FOR ALL '
      'TO humanagi_tenant_rw, humanagi_owner '
      'USING (tenant_id = (SELECT app.current_tenant())) '
      'WITH CHECK (tenant_id = (SELECT app.current_tenant()))', t);
  END LOOP;
END
$$;

-- The site checks of §3, run identically at request time (api), by make-current
-- (null hashes and ids: only import_in_progress applies) and at commit (the
-- worker, excluding the import being committed). Returns the reasons found:
-- import_in_progress alone if it applies; otherwise the 422 reasons, then
-- already_current last.
CREATE FUNCTION app.map_site_checks(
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
    SELECT b.sha256 INTO v_current_sha FROM app.map_bases b WHERE b.map_id = v_current.id
    ORDER BY b.created_at LIMIT 1;
    SELECT v.graph_file_sha256 INTO v_current_graph_sha FROM app.map_versions v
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
REVOKE ALL ON FUNCTION app.map_site_checks(uuid, bytea, bytea, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.map_site_checks(uuid, bytea, bytea, uuid, uuid, uuid) TO humanagi_tenant_rw;

-- The commit of an import (§2 step 5.3), called by the worker after it has
-- verified the stored cloud and written the graph file. In the caller's tenant
-- context and transaction; the caller sets the audit actor (the system).
-- p_base: {object_key, size, point_count, bounds, pcd_header, graph_file_key,
-- grid_algo_version}; object_key and size are ignored when the import reuses
-- the current Map's base. Returns the new version number, or null when a site
-- check failed (the import is then failed with that reason). A repeated call on
-- a committed import returns its number and changes nothing.
CREATE FUNCTION app.map_import_commit(p_import uuid, p_base jsonb) RETURNS integer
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
  RETURN v_number;
END
$$;
REVOKE ALL ON FUNCTION app.map_import_commit(uuid, jsonb) FROM PUBLIC;

-- api (humanagi_tenant_rw): reads every map table; records and cancels
-- imports; make-current (P5) writes site_maps, maps, versions and route rows.
-- No write grants on map_bases and map_grids.
GRANT SELECT ON app.site_maps, app.maps, app.map_bases, app.map_versions, app.route_nodes,
  app.route_edges, app.map_imports, app.map_grids TO humanagi_tenant_rw;
GRANT INSERT, UPDATE ON app.map_imports, app.site_maps, app.maps TO humanagi_tenant_rw;
GRANT INSERT ON app.map_versions, app.route_nodes, app.route_edges TO humanagi_tenant_rw;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
