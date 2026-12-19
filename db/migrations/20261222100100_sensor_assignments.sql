-- Sensor kit assignments and attachments (F-11, Technical Plan §4.2–§4.4;
-- design docs/designs/F-11-sensor-registry.md). Two tenant tables under forced
-- row-level security; the platform functions that assign and withdraw kits
-- (humanagi_platform only, cross-anchored to the platform audit chain as
-- app.prov_invite_tenant_admin is; ADR-0031 and ADR-0037 notes from F-11); the
-- tenant functions that attach and detach (humanagi_tenant_rw only, using the
-- session's tenant and person); and the trigger that detaches a retiring
-- robot's kit. Every error carries a humanagi:<code> hint.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

-- A period during which a tenant holds a kit. The snapshot is the kit's
-- identity at assignment (schema: packages/sensor-schema/schema/assignment-snapshot.schema.json).
CREATE TABLE app.sensor_platform_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  platform_unit_id uuid NOT NULL REFERENCES app.sensor_platform_units (id),
  assigned_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX sensor_platform_assignments_one_current
  ON app.sensor_platform_assignments (platform_unit_id) WHERE withdrawn_at IS NULL;
CREATE INDEX sensor_platform_assignments_tenant_current
  ON app.sensor_platform_assignments (tenant_id) WHERE withdrawn_at IS NULL;

-- A period during which an assigned kit is on one robot. Composite keys keep
-- the kit and the robot in the same tenant.
CREATE TABLE app.sensor_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  assignment_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  attached_at timestamptz NOT NULL DEFAULT now(),
  attached_by uuid NOT NULL REFERENCES app.persons (id),
  detached_at timestamptz,
  detached_by uuid REFERENCES app.persons (id),
  detach_reason text CHECK (detach_reason IN ('detached', 'robot_retired', 'platform_withdrawn')),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, assignment_id) REFERENCES app.sensor_platform_assignments (tenant_id, id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id),
  CONSTRAINT sensor_attachments_detached CHECK ((detached_at IS NULL) = (detach_reason IS NULL))
);
CREATE UNIQUE INDEX sensor_attachments_one_per_assignment
  ON app.sensor_attachments (assignment_id) WHERE detached_at IS NULL;
CREATE UNIQUE INDEX sensor_attachments_one_per_robot
  ON app.sensor_attachments (robot_id) WHERE detached_at IS NULL;
CREATE INDEX sensor_attachments_robot ON app.sensor_attachments (tenant_id, robot_id)
  WHERE detached_at IS NULL;

-- An attachment only ever ends: the single allowed UPDATE sets the three
-- detach columns on a current row and changes nothing else.
CREATE FUNCTION app.sensor_attachments_refuse_reopen() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  IF OLD.detached_at IS NOT NULL OR NEW.detached_at IS NULL
     OR NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id
     OR NEW.assignment_id <> OLD.assignment_id OR NEW.robot_id <> OLD.robot_id
     OR NEW.attached_at <> OLD.attached_at OR NEW.attached_by <> OLD.attached_by THEN
    RAISE EXCEPTION 'an attachment only ends' USING ERRCODE = 'P0001', HINT = 'humanagi:attachment-ended';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.sensor_attachments_refuse_reopen() FROM PUBLIC;
CREATE TRIGGER sensor_attachments_end_only BEFORE UPDATE ON app.sensor_attachments
  FOR EACH ROW EXECUTE FUNCTION app.sensor_attachments_refuse_reopen();

-- Row-level security: forced, so it binds the owner and the definer functions too.
ALTER TABLE app.sensor_platform_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.sensor_platform_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.sensor_platform_assignments FOR ALL
  TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

ALTER TABLE app.sensor_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.sensor_attachments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.sensor_attachments FOR ALL
  TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

-- Tenants read; they attach and detach only through the functions below.
GRANT SELECT ON app.sensor_platform_assignments, app.sensor_attachments TO humanagi_tenant_rw;

-- Platform functions (§4.3) ---------------------------------------------------

-- Checks that p_platform_seq is the platform row this request wrote for this kit.
CREATE FUNCTION app.sensor_check_anchor(
  p_seq bigint, p_action text, p_kit uuid, p_request_id text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  IF p_seq IS NULL OR NOT EXISTS (
    SELECT 1 FROM app.platform_audit_events e -- audit-reviewed: F-11 reads the platform row a sensor kit change is anchored to
    WHERE e.seq = p_seq AND e.action = p_action AND e.target_id = p_kit
      AND e.request_id = p_request_id
  ) THEN
    RAISE EXCEPTION 'platform audit row does not match' USING ERRCODE = 'P0001', HINT = 'humanagi:anchor-mismatch';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION app.sensor_check_anchor(bigint, text, uuid, text) FROM PUBLIC;

-- Assigns a kit to an active tenant: the assignment with its snapshot, the
-- kit's current holder, and the tenant-chain entry naming the platform row.
CREATE FUNCTION app.platform_assign_sensor_kit(
  p_tenant uuid, p_kit uuid, p_request_id text, p_platform_seq bigint
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  v_kit app.sensor_platform_units%ROWTYPE;
  v_status text;
  v_snapshot jsonb;
  v_id uuid;
BEGIN
  IF p_tenant IS NULL OR p_kit IS NULL OR coalesce(p_request_id, '') = '' THEN
    RAISE EXCEPTION 'tenant, kit and request ID required' USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO v_kit FROM app.sensor_platform_units u WHERE u.id = p_kit FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such kit' USING ERRCODE = 'P0001', HINT = 'humanagi:unit-not-found';
  END IF;
  PERFORM app.sensor_check_anchor(p_platform_seq, 'sensors.platform_unit.assigned', p_kit, p_request_id);
  IF v_kit.retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'the kit is retired' USING ERRCODE = 'P0001', HINT = 'humanagi:unit-retired';
  END IF;
  IF v_kit.current_assignment_id IS NOT NULL THEN
    RAISE EXCEPTION 'a tenant holds this kit' USING ERRCODE = 'P0001', HINT = 'humanagi:unit-held';
  END IF;
  SELECT t.status INTO v_status FROM app.tenants t WHERE t.id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such tenant' USING ERRCODE = 'P0001', HINT = 'humanagi:tenant-not-found';
  END IF;
  IF v_status <> 'active' THEN
    RAISE EXCEPTION 'the tenant is not active' USING ERRCODE = 'P0001', HINT = 'humanagi:tenant-not-active';
  END IF;

  SELECT pg_catalog.jsonb_build_object(
    'platformType', pg_catalog.jsonb_build_object('id', v_kit.type_id, 'major', v_kit.type_major),
    'label', v_kit.label,
    'slots', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'slot', m.slot,
          'sensorUnitId', s.id,
          'sensorType', pg_catalog.jsonb_build_object('id', s.type_id, 'major', s.type_major),
          'vendor', s.vendor,
          'identifierKind', s.identifier_kind,
          'identifier', s.identifier,
          'calibration', s.calibration) ORDER BY m.slot)
      FROM app.sensor_platform_unit_members m
      JOIN app.sensor_units s ON s.id = m.sensor_unit_id
      WHERE m.platform_unit_id = p_kit AND m.released_at IS NULL), '[]'::jsonb))
  INTO v_snapshot;

  -- The tenant chain's actor is the system; the append below reads these settings.
  PERFORM pg_catalog.set_config('app.tenant_id', p_tenant::text, true);
  PERFORM pg_catalog.set_config('app.actor_kind', 'system', true);
  PERFORM pg_catalog.set_config('app.actor_id', '', true);
  PERFORM pg_catalog.set_config('app.on_behalf_of', '', true);
  PERFORM pg_catalog.set_config('app.request_id', p_request_id, true);

  INSERT INTO app.sensor_platform_assignments (tenant_id, platform_unit_id, snapshot)
  VALUES (p_tenant, p_kit, v_snapshot) RETURNING id INTO v_id;
  UPDATE app.sensor_platform_units
  SET current_assignment_id = v_id, current_tenant_id = p_tenant WHERE id = p_kit;
  PERFORM app.audit_append('sensors.platform_unit.assigned', 'done', NULL, 'sensor_platform_unit', p_kit, NULL, -- audit-reviewed: F-11 platform function appends the assignment to the tenant chain
    pg_catalog.jsonb_build_object('assignment_id', v_id::text, 'platform_seq', p_platform_seq::text));

  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
  RETURN v_id;
END
$$;
REVOKE ALL ON FUNCTION app.platform_assign_sensor_kit(uuid, uuid, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.platform_assign_sensor_kit(uuid, uuid, text, bigint) TO humanagi_platform;

-- Withdraws a kit from its holder, ending its attachment first.
CREATE FUNCTION app.platform_withdraw_sensor_kit(
  p_kit uuid, p_request_id text, p_platform_seq bigint
) RETURNS TABLE (out_assignment_id uuid, out_ended_attachment boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  v_kit app.sensor_platform_units%ROWTYPE;
  v_robot uuid;
  v_ended boolean := false;
BEGIN
  IF p_kit IS NULL OR coalesce(p_request_id, '') = '' THEN
    RAISE EXCEPTION 'kit and request ID required' USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO v_kit FROM app.sensor_platform_units u WHERE u.id = p_kit FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such kit' USING ERRCODE = 'P0001', HINT = 'humanagi:unit-not-found';
  END IF;
  IF v_kit.current_assignment_id IS NULL THEN
    RAISE EXCEPTION 'no tenant holds this kit' USING ERRCODE = 'P0001', HINT = 'humanagi:not-assigned';
  END IF;
  PERFORM app.sensor_check_anchor(p_platform_seq, 'sensors.platform_unit.withdrawn', p_kit, p_request_id);

  PERFORM pg_catalog.set_config('app.tenant_id', v_kit.current_tenant_id::text, true);
  PERFORM pg_catalog.set_config('app.actor_kind', 'system', true);
  PERFORM pg_catalog.set_config('app.actor_id', '', true);
  PERFORM pg_catalog.set_config('app.on_behalf_of', '', true);
  PERFORM pg_catalog.set_config('app.request_id', p_request_id, true);

  PERFORM 1 FROM app.sensor_platform_assignments a WHERE a.id = v_kit.current_assignment_id FOR UPDATE;
  UPDATE app.sensor_attachments
  SET detached_at = now(), detached_by = NULL, detach_reason = 'platform_withdrawn'
  WHERE assignment_id = v_kit.current_assignment_id AND detached_at IS NULL
  RETURNING robot_id INTO v_robot;
  IF FOUND THEN
    v_ended := true;
    PERFORM app.audit_append('sensors.platform_unit.detached', 'done', NULL, 'robot', v_robot, NULL, -- audit-reviewed: F-11 withdrawal records the ended attachment on the tenant chain
      pg_catalog.jsonb_build_object('assignment_id', v_kit.current_assignment_id::text,
        'reason', 'platform_withdrawn'));
  END IF;
  UPDATE app.sensor_platform_assignments SET withdrawn_at = now()
  WHERE id = v_kit.current_assignment_id;
  UPDATE app.sensor_platform_units SET current_assignment_id = NULL, current_tenant_id = NULL
  WHERE id = p_kit;
  PERFORM app.audit_append('sensors.platform_unit.withdrawn', 'done', NULL, 'sensor_platform_unit', p_kit, NULL, -- audit-reviewed: F-11 platform function appends the withdrawal to the tenant chain
    pg_catalog.jsonb_build_object('assignment_id', v_kit.current_assignment_id::text,
      'platform_seq', p_platform_seq::text));

  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
  RETURN QUERY SELECT v_kit.current_assignment_id, v_ended;
END
$$;
REVOKE ALL ON FUNCTION app.platform_withdraw_sensor_kit(uuid, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.platform_withdraw_sensor_kit(uuid, text, bigint) TO humanagi_platform;

-- Tenant functions (§4.4): no tenant or person argument; both come from the
-- session (app.current_tenant(), app.current_person(), set by the tenant entry
-- point), and forced row-level security still binds them.

CREATE FUNCTION app.attach_sensor_kit(p_site uuid, p_robot uuid, p_assignment uuid)
RETURNS TABLE (out_attachment_id uuid, out_created boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_tenant uuid := app.current_tenant();
  v_person uuid := app.current_person();
  v_existing uuid;
  v_site uuid;
  v_model text;
  v_withdrawn timestamptz;
  v_snapshot jsonb;
  v_id uuid;
BEGIN
  -- A repeat takes no lock and writes nothing.
  SELECT a.id INTO v_existing FROM app.sensor_attachments a
  WHERE a.assignment_id = p_assignment AND a.robot_id = p_robot AND a.detached_at IS NULL;
  IF FOUND THEN
    RETURN QUERY SELECT v_existing, false;
    RETURN;
  END IF;

  SELECT r.site_id, m.code INTO v_site, v_model
  FROM app.robots r JOIN app.robot_models m ON m.id = r.model_id
  WHERE r.id = p_robot AND r.tenant_id = v_tenant
  FOR SHARE OF r;
  -- A retired robot has no site, so it is not found at any site.
  IF NOT FOUND OR v_site IS DISTINCT FROM p_site THEN
    RAISE EXCEPTION 'no such robot at this site' USING ERRCODE = 'P0001', HINT = 'humanagi:not-found';
  END IF;

  SELECT s.withdrawn_at, s.snapshot INTO v_withdrawn, v_snapshot
  FROM app.sensor_platform_assignments s WHERE s.id = p_assignment FOR SHARE;
  IF NOT FOUND OR v_withdrawn IS NOT NULL THEN
    RAISE EXCEPTION 'the kit is not assigned to this tenant' USING ERRCODE = 'P0001', HINT = 'humanagi:assignment-not-current';
  END IF;
  IF EXISTS (SELECT 1 FROM app.sensor_attachments a
             WHERE a.assignment_id = p_assignment AND a.detached_at IS NULL) THEN
    RAISE EXCEPTION 'the kit is on another robot' USING ERRCODE = 'P0001', HINT = 'humanagi:already-attached';
  END IF;
  IF EXISTS (SELECT 1 FROM app.sensor_attachments a
             WHERE a.robot_id = p_robot AND a.detached_at IS NULL) THEN
    RAISE EXCEPTION 'the robot has a kit' USING ERRCODE = 'P0001', HINT = 'humanagi:robot-has-kit';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM app.sensor_descriptors d
    WHERE d.id = v_snapshot -> 'platformType' ->> 'id'
      AND d.major = (v_snapshot -> 'platformType' ->> 'major')::int
      AND d.minor = (SELECT max(x.minor) FROM app.sensor_descriptors x
                     WHERE x.id = d.id AND x.major = d.major)
      AND d.body -> 'robotModels' ? v_model
  ) THEN
    RAISE EXCEPTION 'the kit does not fit this robot model' USING ERRCODE = 'P0001', HINT = 'humanagi:kit-model-mismatch';
  END IF;

  INSERT INTO app.sensor_attachments (tenant_id, assignment_id, robot_id, attached_by)
  VALUES (v_tenant, p_assignment, p_robot, v_person) RETURNING id INTO v_id;
  RETURN QUERY SELECT v_id, true;
END
$$;
REVOKE ALL ON FUNCTION app.attach_sensor_kit(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.attach_sensor_kit(uuid, uuid, uuid) TO humanagi_tenant_rw;

CREATE FUNCTION app.detach_sensor_kit(p_site uuid, p_robot uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_tenant uuid := app.current_tenant();
  v_person uuid := app.current_person();
  v_site uuid;
  v_assignment uuid;
BEGIN
  SELECT r.site_id INTO v_site FROM app.robots r
  WHERE r.id = p_robot AND r.tenant_id = v_tenant FOR SHARE;
  IF NOT FOUND OR v_site IS DISTINCT FROM p_site THEN
    RAISE EXCEPTION 'no such robot at this site' USING ERRCODE = 'P0001', HINT = 'humanagi:not-found';
  END IF;
  UPDATE app.sensor_attachments
  SET detached_at = now(), detached_by = v_person, detach_reason = 'detached'
  WHERE robot_id = p_robot AND detached_at IS NULL
  RETURNING assignment_id INTO v_assignment;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the robot has no kit' USING ERRCODE = 'P0001', HINT = 'humanagi:not-attached';
  END IF;
  RETURN v_assignment;
END
$$;
REVOKE ALL ON FUNCTION app.detach_sensor_kit(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.detach_sensor_kit(uuid, uuid) TO humanagi_tenant_rw;

-- Retiring a robot ends its kit's attachment in the same transaction, with
-- the session's person and actor (the admin who retired it).
CREATE FUNCTION app.sensor_attachments_end_on_retire() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_assignment uuid;
BEGIN
  UPDATE app.sensor_attachments
  SET detached_at = now(),
      detached_by = NULLIF(pg_catalog.current_setting('app.person_id', true), '')::uuid,
      detach_reason = 'robot_retired'
  WHERE tenant_id = NEW.tenant_id AND robot_id = NEW.id AND detached_at IS NULL
  RETURNING assignment_id INTO v_assignment;
  IF FOUND THEN
    PERFORM app.audit_append('sensors.platform_unit.detached', 'done', NULL, 'robot', NEW.id, NULL, -- audit-reviewed: F-11 retiring a robot records its kit's detach on the tenant chain
      pg_catalog.jsonb_build_object('assignment_id', v_assignment::text, 'reason', 'robot_retired'));
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app.sensor_attachments_end_on_retire() FROM PUBLIC;
CREATE TRIGGER sensor_attachments_end_on_robot_retire AFTER UPDATE OF retired_at ON app.robots
  FOR EACH ROW WHEN (OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL)
  EXECUTE FUNCTION app.sensor_attachments_end_on_retire();

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
