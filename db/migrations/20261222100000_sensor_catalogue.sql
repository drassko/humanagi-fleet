-- Sensor catalogue, units and kits (F-11, Technical Plan §4.1; design
-- docs/designs/F-11-sensor-registry.md). Platform tables: no tenant_id and no
-- row-level security. Tenants may read the descriptor catalogue; the unit
-- tables are reached only by humanagi_platform (the host commands) and by the
-- definer functions of 20261222100100_sensor_assignments.sql.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

-- Descriptor versions: immutable once stored (§2.4). `origin` says whether a
-- release shipped it or an operator imported it; operator IDs start with local.
CREATE TABLE app.sensor_descriptors (
  uid uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  id text NOT NULL CHECK (id ~ '^[a-z0-9]+(\.[a-z0-9-]+)+$' AND length(id) <= 100),
  version text NOT NULL CHECK (version ~ '^[0-9]+\.[0-9]+$'),
  major int NOT NULL CHECK (major >= 1),
  minor int NOT NULL CHECK (minor >= 0),
  kind text NOT NULL CHECK (kind IN ('SensorType', 'SensorPlatformType')),
  origin text NOT NULL CHECK (origin IN ('release', 'operator')),
  body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  loaded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sensor_descriptors_version_parts CHECK (version = major || '.' || minor),
  CONSTRAINT sensor_descriptors_origin_prefix CHECK ((origin = 'operator') = (id LIKE 'local.%'))
);
CREATE UNIQUE INDEX sensor_descriptors_id_version ON app.sensor_descriptors (id, version);
CREATE INDEX sensor_descriptors_id_major_minor ON app.sensor_descriptors (id, major, minor DESC);

CREATE FUNCTION app.sensor_descriptors_refuse_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'sensor descriptor versions never change'
    USING ERRCODE = 'P0001', HINT = 'humanagi:descriptor-immutable';
END
$$;
REVOKE ALL ON FUNCTION app.sensor_descriptors_refuse_change() FROM PUBLIC;
CREATE TRIGGER sensor_descriptors_append_only BEFORE UPDATE OR DELETE ON app.sensor_descriptors
  FOR EACH ROW EXECUTE FUNCTION app.sensor_descriptors_refuse_change();

-- Sensor units: one physical sensor, by vendor serial or, without one, by the
-- platform owner's asset tag. `vendor` is null only when the type's vendor is
-- unconfirmed (the command copies it from the descriptor).
CREATE TABLE app.sensor_units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type_id text NOT NULL,
  type_major int NOT NULL CHECK (type_major >= 1),
  vendor text CHECK (vendor IS NULL OR length(vendor) BETWEEN 1 AND 100),
  identifier_kind text NOT NULL CHECK (identifier_kind IN ('vendor_serial', 'asset_tag')),
  identifier text NOT NULL CHECK (length(identifier) BETWEEN 1 AND 128),
  identifier_key text NOT NULL
    GENERATED ALWAYS AS (upper(regexp_replace(identifier, '\s', '', 'g'))) STORED,
  calibration jsonb CHECK (calibration IS NULL OR jsonb_typeof(calibration) = 'object'),
  registered_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz
);
CREATE UNIQUE INDEX sensor_units_identifier_current
  ON app.sensor_units (identifier_kind, coalesce(vendor, ''), identifier_key)
  WHERE retired_at IS NULL;

-- Sensor kits (platform units). The current holder is kept here so platform
-- code never reads the tenant assignment table; only the two platform
-- functions change it.
CREATE TABLE app.sensor_platform_units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type_id text NOT NULL,
  type_major int NOT NULL CHECK (type_major >= 1),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 64),
  registered_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  current_assignment_id uuid,
  current_tenant_id uuid REFERENCES app.tenants (id),
  CONSTRAINT sensor_platform_units_holder
    CHECK ((current_assignment_id IS NULL) = (current_tenant_id IS NULL)),
  CONSTRAINT sensor_platform_units_retired_not_held
    CHECK (retired_at IS NULL OR current_assignment_id IS NULL)
);
CREATE UNIQUE INDEX sensor_platform_units_label_current ON app.sensor_platform_units (label)
  WHERE retired_at IS NULL;

-- Which sensor unit is in which slot of a kit. A released row is history.
CREATE TABLE app.sensor_platform_unit_members (
  platform_unit_id uuid NOT NULL REFERENCES app.sensor_platform_units (id),
  slot text NOT NULL CHECK (slot ~ '^[a-z][a-z0-9_]*$'),
  sensor_unit_id uuid NOT NULL REFERENCES app.sensor_units (id),
  added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  released_at timestamptz,
  PRIMARY KEY (platform_unit_id, slot, added_at)
);
CREATE UNIQUE INDEX sensor_platform_unit_members_unit_current
  ON app.sensor_platform_unit_members (sensor_unit_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX sensor_platform_unit_members_slot_current
  ON app.sensor_platform_unit_members (platform_unit_id, slot) WHERE released_at IS NULL;

-- A kit's members never change while a tenant holds it (the snapshot would lie).
CREATE FUNCTION app.sensor_members_refuse_while_held() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_kit uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.platform_unit_id ELSE NEW.platform_unit_id END;
BEGIN
  IF EXISTS (
    SELECT 1 FROM app.sensor_platform_units u
    WHERE u.id = v_kit AND u.current_assignment_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'a tenant holds this kit' USING ERRCODE = 'P0001', HINT = 'humanagi:unit-held';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
REVOKE ALL ON FUNCTION app.sensor_members_refuse_while_held() FROM PUBLIC;
CREATE TRIGGER sensor_platform_unit_members_frozen_while_held
  BEFORE INSERT OR UPDATE OR DELETE ON app.sensor_platform_unit_members
  FOR EACH ROW EXECUTE FUNCTION app.sensor_members_refuse_while_held();

-- Grants. The host commands (humanagi_platform) insert and retire; only the
-- definer functions change a kit's current holder. The import checks a kit
-- type's robot models against app.robot_models (a platform catalogue).
GRANT SELECT, INSERT ON app.sensor_descriptors, app.sensor_units, app.sensor_platform_units,
  app.sensor_platform_unit_members TO humanagi_platform;
GRANT UPDATE (retired_at) ON app.sensor_units, app.sensor_platform_units TO humanagi_platform;
GRANT UPDATE (released_at) ON app.sensor_platform_unit_members TO humanagi_platform;
GRANT SELECT ON app.robot_models TO humanagi_platform;
GRANT SELECT ON app.sensor_descriptors TO humanagi_tenant_rw;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
