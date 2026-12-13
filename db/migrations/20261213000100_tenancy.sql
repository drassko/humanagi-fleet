-- Tenancy data model and row-level security (F-03, ADR-0014, ADR-0037).
-- Objects are created as humanagi_owner. The migration ends with RESET ROLE,
-- because dbmate records it in public.schema_migrations in the same transaction,
-- as `postgres`. Data steps on tenant tables in later migrations run after
-- RESET ROLE, in a section marked "-- data step" (the policies bind the owner too).
-- migrate:up
SET LOCAL ROLE humanagi_owner;

-- Tenant context ------------------------------------------------------------

-- Raises when no tenant is set. An empty string counts as missing: after COMMIT
-- a pooled connection returns '' for a transaction-local setting, not null.
CREATE FUNCTION app.current_tenant() RETURNS uuid
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  v text := pg_catalog.current_setting('app.tenant_id', true);
BEGIN
  IF v IS NULL OR v = '' THEN
    RAISE EXCEPTION 'tenant context not set'
      USING ERRCODE = 'P0001', HINT = 'humanagi:tenant-context';
  END IF;
  RETURN v::uuid;
END
$$;

CREATE FUNCTION app.current_person() RETURNS uuid
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  v text := pg_catalog.current_setting('app.person_id', true);
BEGIN
  IF v IS NULL OR v = '' THEN
    RAISE EXCEPTION 'person context not set'
      USING ERRCODE = 'P0001', HINT = 'humanagi:person-context';
  END IF;
  RETURN v::uuid;
END
$$;

GRANT EXECUTE ON FUNCTION app.current_tenant() TO humanagi_tenant_rw;
GRANT EXECUTE ON FUNCTION app.current_person() TO humanagi_tenant_rw;

CREATE FUNCTION app.touch_updated_at() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$$;

-- Platform tables (no tenant_id, no RLS; nothing granted to humanagi_api) ----

CREATE TABLE app.tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  keycloak_org_id text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One row per human, global across tenants. email is nullable and not unique:
-- Keycloak owns identity.
CREATE TABLE app.persons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  keycloak_subject text NOT NULL UNIQUE,
  display_name text NOT NULL,
  email text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON app.tenants, app.persons TO humanagi_platform;

-- Tenant tables ---------------------------------------------------------------

-- timezone is an IANA name, checked by the API that writes sites (F-31): the
-- database's own list changes with tzdata updates.
CREATE TABLE app.sites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  timezone text NOT NULL,
  address text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE app.memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  person_id uuid NOT NULL REFERENCES app.persons (id),
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'suspended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, person_id)
);

-- A grant requires a membership of the same person in the same tenant, and can
-- only point at a site of the same tenant (composite keys). A grant is never
-- edited: it is deleted and re-created, so it has no updated_at.
CREATE TABLE app.role_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  person_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('tenant_admin', 'site_manager', 'operator', 'analyst', 'viewer')),
  site_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.memberships (tenant_id, person_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT role_grants_tenant_admin_tenant_wide CHECK (role <> 'tenant_admin' OR site_id IS NULL)
);

-- The all-zero UUID stands for "whole tenant": a unique index treats two nulls
-- as different.
CREATE UNIQUE INDEX role_grants_unique
  ON app.role_grants (tenant_id, person_id, role, coalesce(site_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE TRIGGER tenants_touch_updated_at BEFORE UPDATE ON app.tenants
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER persons_touch_updated_at BEFORE UPDATE ON app.persons
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER sites_touch_updated_at BEFORE UPDATE ON app.sites
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER memberships_touch_updated_at BEFORE UPDATE ON app.memberships
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- Row-level security: forced, so it binds the owner too. The function is called
-- as a scalar subquery, evaluated once per statement (InitPlan), not per row.
ALTER TABLE app.sites ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.sites FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.sites FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

ALTER TABLE app.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.memberships FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

ALTER TABLE app.role_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.role_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.role_grants FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

GRANT SELECT, INSERT, UPDATE, DELETE ON app.sites, app.memberships, app.role_grants TO humanagi_tenant_rw;

-- Lookups ---------------------------------------------------------------------

-- Organization ID → tenant, before a tenant context exists (T2). SQL, not
-- PL/pgSQL: in PL/pgSQL the output columns would clash with table columns.
CREATE FUNCTION app.resolve_tenant(org_id text)
RETURNS TABLE (tenant_id uuid, status text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT t.id, t.status FROM app.tenants t WHERE t.keycloak_org_id = org_id LIMIT 1;
$$;
GRANT EXECUTE ON FUNCTION app.resolve_tenant(text) TO humanagi_api;

-- The current person's grants in the current tenant, from active memberships
-- only. Runs with the caller's rights inside db.tx, so RLS also applies.
CREATE FUNCTION app.current_grants()
RETURNS TABLE (role text, site_id uuid)
LANGUAGE sql STABLE SECURITY INVOKER
AS $$
  SELECT g.role, g.site_id
  FROM app.role_grants g
  JOIN app.memberships m ON m.tenant_id = g.tenant_id AND m.person_id = g.person_id
  WHERE g.person_id = (SELECT app.current_person())
    AND m.status = 'active';
$$;
GRANT EXECUTE ON FUNCTION app.current_grants() TO humanagi_tenant_rw;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
