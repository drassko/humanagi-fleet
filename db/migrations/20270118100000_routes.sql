-- F-17a route planner workspace, phase P2 (docs/designs/F-17a-route-planner-workspace.md, plan
-- item 4).
--   tables        routes (one per named route; name unique per site, ignoring case), route_drafts
--                 (at most one per route; the F-15a lease columns), route_versions (insert-only),
--                 route_validity (insert-only; written only through route_validity_put)
--   functions     route_draft_take (takes a route draft's lease, as map_draft_take), and
--                 route_validity_put (stores one validity answer once; audits and publishes a
--                 needs_replan answer as the system)
-- migrate:up

SET LOCAL ROLE humanagi_owner;

-- A named route at a site (TP §2). latest_version is null until the first publish; the api
-- deletes a route only while it is null (F17-D13).
CREATE TABLE app.routes (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  name text NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 80),
  latest_version integer CHECK (latest_version IS NULL OR latest_version >= 1),
  created_by uuid NOT NULL REFERENCES app.persons (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id)
);
CREATE UNIQUE INDEX routes_name ON app.routes (tenant_id, site_id, lower(name));
CREATE INDEX routes_site ON app.routes (tenant_id, site_id);

-- A route's working copy (TP §2, §4): one per route, the F-15a lease columns, no base version.
CREATE TABLE app.route_drafts (
  route_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  holder_id uuid,
  fencing integer NOT NULL DEFAULT 0 CHECK (fencing >= 0),
  lease_expires_at timestamptz,
  state text NOT NULL DEFAULT 'editing' CHECK (state IN ('editing', 'closed')),
  created_by uuid NOT NULL REFERENCES app.persons (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, route_id),
  FOREIGN KEY (tenant_id, route_id) REFERENCES app.routes (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  CONSTRAINT route_drafts_lease CHECK ((holder_id IS NULL) = (lease_expires_at IS NULL))
);

-- A published route version (TP §2): the server's legs on one map version and engine version.
-- Insert-only.
CREATE TABLE app.route_versions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  route_id uuid NOT NULL,
  number integer NOT NULL CHECK (number >= 1),
  map_version_id uuid NOT NULL,
  engine_version integer NOT NULL CHECK (engine_version >= 1),
  robot_model text NOT NULL CHECK (length(robot_model) BETWEEN 1 AND 16),
  start_node integer NOT NULL CHECK (start_node >= 0),
  end_node integer NOT NULL CHECK (end_node >= 0),
  stops jsonb NOT NULL CHECK (jsonb_typeof(stops) = 'array'),
  legs jsonb NOT NULL CHECK (jsonb_typeof(legs) = 'array'),
  length_m double precision NOT NULL CHECK (length_m >= 0),
  time_s double precision NOT NULL CHECK (time_s >= 0),
  plan_id uuid,
  plan_result jsonb CHECK (plan_result IS NULL OR jsonb_typeof(plan_result) = 'object'),
  note text CHECK (note IS NULL OR length(note) <= 500),
  published_by uuid NOT NULL REFERENCES app.persons (id),
  published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, route_id) REFERENCES app.routes (tenant_id, id),
  FOREIGN KEY (tenant_id, map_version_id) REFERENCES app.map_versions (tenant_id, id),
  CONSTRAINT route_versions_plan CHECK ((plan_id IS NULL) = (plan_result IS NULL))
);
CREATE UNIQUE INDEX route_versions_number ON app.route_versions (tenant_id, route_id, number);

-- One validity answer per route version, map version and engine version (TP §3), written once
-- through route_validity_put. Insert-only.
CREATE TABLE app.route_validity (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  route_version_id uuid NOT NULL,
  map_version_id uuid NOT NULL,
  engine_version integer NOT NULL CHECK (engine_version >= 1),
  state text NOT NULL CHECK (state IN ('valid', 'needs_replan')),
  reasons jsonb NOT NULL CHECK (jsonb_typeof(reasons) = 'array'),
  notes jsonb NOT NULL CHECK (jsonb_typeof(notes) = 'array'),
  time_s double precision NOT NULL CHECK (time_s >= 0),
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, route_version_id, map_version_id, engine_version),
  FOREIGN KEY (tenant_id, route_version_id) REFERENCES app.route_versions (tenant_id, id),
  FOREIGN KEY (tenant_id, map_version_id) REFERENCES app.map_versions (tenant_id, id),
  CONSTRAINT route_validity_reasons CHECK ((state = 'valid') = (jsonb_array_length(reasons) = 0))
);

ALTER TABLE app.routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.routes FORCE ROW LEVEL SECURITY;
ALTER TABLE app.route_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.route_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE app.route_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.route_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE app.route_validity ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.route_validity FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.routes FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant())) WITH CHECK (tenant_id = (SELECT app.current_tenant()));
CREATE POLICY tenant_isolation ON app.route_drafts FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant())) WITH CHECK (tenant_id = (SELECT app.current_tenant()));
CREATE POLICY tenant_isolation ON app.route_versions FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant())) WITH CHECK (tenant_id = (SELECT app.current_tenant()));
CREATE POLICY tenant_isolation ON app.route_validity FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant())) WITH CHECK (tenant_id = (SELECT app.current_tenant()));

GRANT SELECT, INSERT, DELETE ON app.routes TO humanagi_tenant_rw;
GRANT UPDATE (name, latest_version) ON app.routes TO humanagi_tenant_rw;
GRANT SELECT, INSERT, DELETE ON app.route_drafts TO humanagi_tenant_rw;
GRANT UPDATE (document, revision, holder_id, fencing, lease_expires_at, state, updated_at)
  ON app.route_drafts TO humanagi_tenant_rw;
GRANT SELECT, INSERT ON app.route_versions TO humanagi_tenant_rw;
GRANT SELECT ON app.route_validity TO humanagi_tenant_rw;

-- Takes a route draft's lease for p_person (TP §4), as map_draft_take: the fencing number goes up,
-- so the previous holder's saves are refused. The api checks that the lease has lapsed or that
-- the person is a tenant admin.
CREATE FUNCTION app.route_draft_take(p_route uuid, p_person uuid) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_fencing integer;
BEGIN
  UPDATE app.route_drafts
  SET holder_id = p_person, fencing = fencing + 1, lease_expires_at = now() + interval '2 minutes',
      updated_at = now()
  WHERE route_id = p_route AND state <> 'closed'
  RETURNING fencing INTO v_fencing;
  IF v_fencing IS NULL THEN
    RAISE EXCEPTION 'no open draft for route %', p_route USING ERRCODE = 'P0002';
  END IF;
  RETURN v_fencing;
END
$$;
REVOKE ALL ON FUNCTION app.route_draft_take(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.route_draft_take(uuid, uuid) TO humanagi_tenant_rw;

-- Stores one validity answer once (TP §3). The route version and the map version must be the
-- caller's tenant's and on one site. When it inserts a needs_replan answer it appends
-- routes.validity.flagged as the system (saving and restoring the request's actor, as
-- route_plan_sweep does) and publishes site.route.changed. Returns whether it inserted.
CREATE FUNCTION app.route_validity_put(p_route_version uuid, p_map_version uuid, p_engine integer,
    p_state text, p_reasons jsonb, p_notes jsonb, p_time_s double precision) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_tenant uuid := app.current_tenant();
  v_site uuid;
  v_route uuid;
  v_rows integer;
  v_codes jsonb;
  v_saved text[];
BEGIN
  SELECT r.site_id, r.id INTO v_site, v_route
  FROM app.route_versions rv
  JOIN app.routes r ON r.id = rv.route_id AND r.tenant_id = rv.tenant_id
  JOIN app.map_versions mv ON mv.id = p_map_version AND mv.tenant_id = rv.tenant_id
  WHERE rv.id = p_route_version AND rv.tenant_id = v_tenant AND mv.site_id = r.site_id;
  IF v_site IS NULL THEN
    RAISE EXCEPTION 'no such route version and map version on one site' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO app.route_validity (tenant_id, route_version_id, map_version_id, engine_version, state,
                                  reasons, notes, time_s)
  VALUES (v_tenant, p_route_version, p_map_version, p_engine, p_state, p_reasons, p_notes, p_time_s)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RETURN false;
  END IF;
  IF p_state = 'needs_replan' THEN
    SELECT coalesce(jsonb_agg(DISTINCT x ->> 'code'), '[]'::jsonb) INTO v_codes
    FROM jsonb_array_elements(p_reasons) x;
    v_saved := ARRAY[
      pg_catalog.current_setting('app.request_id', true), pg_catalog.current_setting('app.actor_kind', true),
      pg_catalog.current_setting('app.actor_id', true), pg_catalog.current_setting('app.on_behalf_of', true),
      pg_catalog.current_setting('app.person_id', true)];
    PERFORM pg_catalog.set_config('app.actor_kind', 'system', true);
    PERFORM pg_catalog.set_config('app.actor_id', '', true);
    PERFORM pg_catalog.set_config('app.on_behalf_of', '', true);
    PERFORM pg_catalog.set_config('app.person_id', '', true);
    PERFORM app.audit_append('routes.validity.flagged', 'done', NULL, 'route', v_route, -- audit-reviewed: F-17a a stored needs_replan answer, as the system (TP §3)
      NULL, jsonb_build_object('site_id', v_site, 'route_version_id', p_route_version,
        'map_version_id', p_map_version, 'engine_version', p_engine, 'reason_codes', v_codes));
    PERFORM pg_catalog.set_config('app.request_id', coalesce(v_saved[1], ''), true);
    PERFORM pg_catalog.set_config('app.actor_kind', coalesce(v_saved[2], ''), true);
    PERFORM pg_catalog.set_config('app.actor_id', coalesce(v_saved[3], ''), true);
    PERFORM pg_catalog.set_config('app.on_behalf_of', coalesce(v_saved[4], ''), true);
    PERFORM pg_catalog.set_config('app.person_id', coalesce(v_saved[5], ''), true);
    PERFORM pg_notify('hf_live_site', jsonb_build_object(
      'v', 1, 'type', 'site.route.changed', 'tenantId', v_tenant, 'siteId', v_site,
      'routeId', v_route, 'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text);
  END IF;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION app.route_validity_put(uuid, uuid, integer, text, jsonb, jsonb, double precision)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.route_validity_put(uuid, uuid, integer, text, jsonb, jsonb, double precision)
  TO humanagi_tenant_rw;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
