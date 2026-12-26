-- F-15a plan item 39 (design Technical Plan §10; F15a-R12): with robot reviews
-- in place, every same-cloud import is refused with use_robot_review: a
-- robot's changed graph on the current Map's point cloud is reviewed onto the
-- draft, not imported as a version. The editor checks of
-- 20270101100000_map_editor.sql otherwise stay as they were (the request-time
-- check in the import route and the commit's both call this function).
-- migrate:up

SET LOCAL ROLE humanagi_owner;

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

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
