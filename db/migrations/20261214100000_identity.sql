-- Sign-in, sessions, platform grants and settings (F-04, Technical Plan §6;
-- ADR-0031, ADR-0039). The three new tables are platform tables: no tenant_id,
-- no runtime-role grants except humanagi_platform's INSERT on platform_grants.
-- The API reaches them only through the SECURITY DEFINER functions below. Every
-- time is passed in by the caller, never now(), so the API's injectable clock
-- works at every layer. Output columns are named out_* (PL/pgSQL would otherwise
-- clash with table columns).
-- migrate:up
SET LOCAL ROLE humanagi_owner;

-- Changes to F-03 tables ------------------------------------------------------

ALTER TABLE app.tenants DROP CONSTRAINT tenants_status_check;
ALTER TABLE app.tenants ADD CONSTRAINT tenants_status_check
  CHECK (status IN ('provisioning', 'active', 'suspended'));

-- The expiry of the person's one-time code (a Keycloak temporary password).
-- Set by every command that issues one; cleared at the first verified callback
-- within it (Technical Plan §2 step 5).
ALTER TABLE app.persons ADD COLUMN code_expires_at timestamptz;

-- New platform tables ---------------------------------------------------------

CREATE TABLE app.console_sessions (
  id_hash bytea PRIMARY KEY CHECK (length(id_hash) = 32),
  person_id uuid NOT NULL REFERENCES app.persons (id) ON DELETE CASCADE,
  authority text NOT NULL CHECK (authority IN ('platform', 'tenant')),
  session_tenant_id uuid REFERENCES app.tenants (id) ON DELETE CASCADE,
  session_org_alias text,
  kc_sid text NOT NULL,
  step_up_at timestamptz,
  created_at timestamptz NOT NULL,
  last_active_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  CONSTRAINT console_sessions_authority_tenant CHECK (
    (authority = 'tenant') = (session_tenant_id IS NOT NULL)
    AND (authority = 'tenant') = (session_org_alias IS NOT NULL))
);
CREATE INDEX console_sessions_person ON app.console_sessions (person_id);
CREATE INDEX console_sessions_expires ON app.console_sessions (expires_at);

-- The super admin grant (ADR-0031). Written only by platform:create-super-admin,
-- as humanagi_platform; nothing in Keycloak confers it.
CREATE TABLE app.platform_grants (
  person_id uuid PRIMARY KEY REFERENCES app.persons (id),
  role text NOT NULL CHECK (role = 'super_admin'),
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON app.platform_grants TO humanagi_platform;

CREATE TABLE app.person_settings (
  person_id uuid PRIMARY KEY REFERENCES app.persons (id) ON DELETE CASCADE,
  theme text NOT NULL CHECK (theme IN ('dark', 'light')),
  nav_collapsed boolean NOT NULL,
  updated_at timestamptz NOT NULL
);

-- Functions for the API (humanagi_api) ----------------------------------------
-- T2 relaxation (Technical Plan §6, ADR-0037 note): upsert_person,
-- person_code_used and platform_grant_of take the subject or person the API has
-- just read from an ID token it verified, or from the session afterwards.

CREATE FUNCTION app.upsert_person(p_subject text, p_name text, p_email text)
RETURNS TABLE (out_id uuid, out_code_expires_at timestamptz)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  INSERT INTO app.persons AS p (keycloak_subject, display_name, email)
  VALUES (p_subject, p_name, p_email)
  ON CONFLICT (keycloak_subject) DO UPDATE
    SET display_name = EXCLUDED.display_name, email = EXCLUDED.email
  RETURNING p.id, p.code_expires_at;
$$;
GRANT EXECUTE ON FUNCTION app.upsert_person(text, text, text) TO humanagi_api, humanagi_platform;

CREATE FUNCTION app.person_code_used(p_person uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  UPDATE app.persons SET code_expires_at = NULL WHERE id = p_person;
$$;
GRANT EXECUTE ON FUNCTION app.person_code_used(uuid) TO humanagi_api;

CREATE FUNCTION app.tenant_summary(p_tenant uuid)
RETURNS TABLE (out_name text, out_status text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT t.name, t.status FROM app.tenants t WHERE t.id = p_tenant;
$$;
GRANT EXECUTE ON FUNCTION app.tenant_summary(uuid) TO humanagi_api;

CREATE FUNCTION app.platform_grant_of(p_person uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM app.platform_grants g WHERE g.person_id = p_person);
$$;
GRANT EXECUTE ON FUNCTION app.platform_grant_of(uuid) TO humanagi_api;

-- Sessions (Technical Plan §1). The cookie value itself is never stored.
CREATE FUNCTION app.session_create(
  p_id_hash bytea, p_person uuid, p_authority text, p_tenant uuid, p_org_alias text,
  p_kc_sid text, p_step_up_at timestamptz, p_now timestamptz, p_expires_at timestamptz
) RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  INSERT INTO app.console_sessions (id_hash, person_id, authority, session_tenant_id,
    session_org_alias, kc_sid, step_up_at, created_at, last_active_at, expires_at)
  VALUES (p_id_hash, p_person, p_authority, p_tenant, p_org_alias, p_kc_sid, p_step_up_at,
    p_now, p_now, p_expires_at);
$$;
GRANT EXECUTE ON FUNCTION app.session_create(bytea, uuid, text, uuid, text, text, timestamptz, timestamptz, timestamptz)
  TO humanagi_api;

CREATE FUNCTION app.session_get(p_id_hash bytea) RETURNS SETOF app.console_sessions
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT * FROM app.console_sessions s WHERE s.id_hash = p_id_hash;
$$;
GRANT EXECUTE ON FUNCTION app.session_get(bytea) TO humanagi_api;

CREATE FUNCTION app.session_touch(p_id_hash bytea, p_now timestamptz) RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  UPDATE app.console_sessions SET last_active_at = p_now WHERE id_hash = p_id_hash;
$$;
GRANT EXECUTE ON FUNCTION app.session_touch(bytea, timestamptz) TO humanagi_api;

CREATE FUNCTION app.session_delete(p_id_hash bytea) RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  DELETE FROM app.console_sessions WHERE id_hash = p_id_hash;
$$;
GRANT EXECUTE ON FUNCTION app.session_delete(bytea) TO humanagi_api;

-- Deletes sessions past their maximum or idle for p_idle_s; returns the count.
CREATE FUNCTION app.session_sweep(p_now timestamptz, p_idle_s integer) RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM app.console_sessions
    WHERE expires_at <= p_now OR last_active_at <= p_now - make_interval(secs => p_idle_s)
    RETURNING 1)
  SELECT count(*)::integer FROM gone;
$$;
GRANT EXECUTE ON FUNCTION app.session_sweep(timestamptz, integer) TO humanagi_api;

-- Settings of the person whose session this is; the person is found inside,
-- never passed in.
CREATE FUNCTION app.settings_get(p_id_hash bytea)
RETURNS TABLE (out_theme text, out_nav_collapsed boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT ps.theme, ps.nav_collapsed
  FROM app.console_sessions s JOIN app.person_settings ps ON ps.person_id = s.person_id
  WHERE s.id_hash = p_id_hash;
$$;
GRANT EXECUTE ON FUNCTION app.settings_get(bytea) TO humanagi_api;

CREATE FUNCTION app.settings_put(p_id_hash bytea, p_theme text, p_nav_collapsed boolean, p_now timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_person uuid;
BEGIN
  SELECT s.person_id INTO v_person FROM app.console_sessions s WHERE s.id_hash = p_id_hash;
  IF v_person IS NULL THEN
    RAISE EXCEPTION 'session not found' USING ERRCODE = 'P0001', HINT = 'humanagi:session';
  END IF;
  INSERT INTO app.person_settings (person_id, theme, nav_collapsed, updated_at)
  VALUES (v_person, p_theme, p_nav_collapsed, p_now)
  ON CONFLICT (person_id) DO UPDATE
    SET theme = EXCLUDED.theme, nav_collapsed = EXCLUDED.nav_collapsed, updated_at = EXCLUDED.updated_at;
END
$$;
GRANT EXECUTE ON FUNCTION app.settings_put(bytea, text, boolean, timestamptz) TO humanagi_api;

-- Functions for provisioning (humanagi_platform) ------------------------------

CREATE FUNCTION app.session_delete_by_person(p_person uuid) RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  WITH gone AS (DELETE FROM app.console_sessions WHERE person_id = p_person RETURNING 1)
  SELECT count(*)::integer FROM gone;
$$;
GRANT EXECUTE ON FUNCTION app.session_delete_by_person(uuid) TO humanagi_platform;

-- The only way the platform role touches tenant tables: the first tenant admin's
-- active membership and tenant_admin grant, each written once (a resumed
-- tenant:create finds them) and appended to the tenant's chain as actor system.
CREATE FUNCTION app.provision_tenant_admin(p_tenant uuid, p_person uuid, p_request_id text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  v_id uuid;
BEGIN
  IF p_tenant IS NULL OR p_person IS NULL OR coalesce(p_request_id, '') = '' THEN
    RAISE EXCEPTION 'tenant, person and request ID required' USING ERRCODE = 'P0001';
  END IF;
  -- Forced RLS binds the owner too; the audit actor is the system (no one is signed in).
  PERFORM pg_catalog.set_config('app.tenant_id', p_tenant::text, true);
  PERFORM pg_catalog.set_config('app.actor_kind', 'system', true);
  PERFORM pg_catalog.set_config('app.actor_id', '', true);
  PERFORM pg_catalog.set_config('app.request_id', p_request_id, true);

  INSERT INTO app.memberships (tenant_id, person_id, status)
  VALUES (p_tenant, p_person, 'active')
  ON CONFLICT (tenant_id, person_id) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    PERFORM app.audit_append('users.membership.created', 'done', NULL, 'membership', v_id, NULL, -- audit-reviewed: F-04 provision_tenant_admin appends the first admin's membership and grant rows
      pg_catalog.jsonb_build_object('tenant_id', p_tenant::text, 'person_id', p_person::text));
  END IF;

  v_id := NULL;
  INSERT INTO app.role_grants (tenant_id, person_id, role, site_id)
  SELECT p_tenant, p_person, 'tenant_admin', NULL
  WHERE NOT EXISTS (
    SELECT 1 FROM app.role_grants g
    WHERE g.tenant_id = p_tenant AND g.person_id = p_person AND g.role = 'tenant_admin')
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    PERFORM app.audit_append('users.role_grant.granted', 'done', NULL, 'role_grant', v_id, NULL, -- audit-reviewed: F-04 provision_tenant_admin appends the first admin's membership and grant rows
      pg_catalog.jsonb_build_object('tenant_id', p_tenant::text, 'person_id', p_person::text,
        'role', 'tenant_admin'));
  END IF;

  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
END
$$;
GRANT EXECUTE ON FUNCTION app.provision_tenant_admin(uuid, uuid, text) TO humanagi_platform;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
