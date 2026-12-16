-- Console tenant provisioning (F-39, Technical Plan §2; design
-- docs/designs/F-39-super-admin-create-tenant.md; ADR-0040). A new runtime
-- role, humanagi_provisioner, for the provisioning broker: it holds no table
-- grants and may execute only the functions below and app.upsert_person. The
-- functions are SECURITY DEFINER, owned by humanagi_owner. The role's login and
-- password are set by db-provision (deploy/compose/postgres/provision-roles.sql).
-- migrate:up

-- As postgres: the role belongs to the cluster, so this tolerates one that
-- already exists (as 20261213000000_database_roles.sql does).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'humanagi_provisioner') THEN
    CREATE ROLE humanagi_provisioner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
  END IF;
END
$$;
ALTER ROLE humanagi_provisioner SET search_path = app, public;
ALTER ROLE humanagi_provisioner SET statement_timeout = '30s';
ALTER ROLE humanagi_provisioner SET idle_in_transaction_session_timeout = '60s';

SET LOCAL ROLE humanagi_owner;

GRANT USAGE ON SCHEMA app TO humanagi_provisioner;

-- Tenant reads ----------------------------------------------------------------

-- Every tenant, with whether it still awaits its first admin: no active
-- membership holds an all-sites tenant_admin grant. The membership tables have
-- forced row-level security, so the tenant context is set per tenant and
-- restored afterwards.
CREATE FUNCTION app.prov_tenants()
RETURNS TABLE (out_id uuid, out_name text, out_org_id text, out_status text,
  out_email_domains text[], out_created_at timestamptz, out_awaiting_first_admin boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  t record;
BEGIN
  FOR t IN
    SELECT x.id, x.name, x.keycloak_org_id, x.status, x.email_domains, x.created_at
    FROM app.tenants x ORDER BY x.name, x.id
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t.id::text, true);
    out_id := t.id;
    out_name := t.name;
    out_org_id := t.keycloak_org_id;
    out_status := t.status;
    out_email_domains := t.email_domains;
    out_created_at := t.created_at;
    out_awaiting_first_admin := NOT EXISTS (
      SELECT 1 FROM app.role_grants g
      JOIN app.memberships m ON m.tenant_id = g.tenant_id AND m.person_id = g.person_id
      WHERE g.tenant_id = t.id AND g.role = 'tenant_admin' AND g.site_id IS NULL
        AND m.status = 'active');
    RETURN NEXT;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
END
$$;

CREATE FUNCTION app.prov_tenant(p_id uuid)
RETURNS TABLE (out_id uuid, out_name text, out_org_id text, out_status text,
  out_email_domains text[], out_created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT t.id, t.name, t.keycloak_org_id, t.status, t.email_domains, t.created_at
  FROM app.tenants t WHERE t.id = p_id;
$$;

CREATE FUNCTION app.prov_tenant_by_org(p_org text)
RETURNS TABLE (out_id uuid, out_name text, out_org_id text, out_status text,
  out_email_domains text[], out_created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT t.id, t.name, t.keycloak_org_id, t.status, t.email_domains, t.created_at
  FROM app.tenants t WHERE t.keycloak_org_id = p_org;
$$;

-- Tenant writes ---------------------------------------------------------------

CREATE FUNCTION app.prov_insert_tenant(p_name text, p_org text) RETURNS uuid
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  INSERT INTO app.tenants (name, keycloak_org_id, status)
  VALUES (p_name, p_org, 'provisioning')
  RETURNING id;
$$;

-- Sets the tenant's email domains; answers whether they changed. A domain
-- belongs to one tenant only (D6): the lock serialises every claim, so of two
-- concurrent claims on one domain the second sees the first's commit.
CREATE FUNCTION app.prov_set_email_domains(p_tenant uuid, p_domains text[]) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_changed boolean;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('humanagi.tenant-domains', 0));
  IF EXISTS (
    SELECT 1 FROM app.tenants t WHERE t.id <> p_tenant AND t.email_domains && p_domains
  ) THEN
    RAISE EXCEPTION 'an email domain belongs to another tenant'
      USING ERRCODE = 'P0001', HINT = 'humanagi:domain-taken';
  END IF;
  UPDATE app.tenants SET email_domains = p_domains
  WHERE id = p_tenant AND email_domains IS DISTINCT FROM p_domains;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  RETURN v_changed;
END
$$;

-- Only provisioning → active; a suspended tenant stays suspended.
CREATE FUNCTION app.prov_set_tenant_active(p_tenant uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_changed boolean;
BEGIN
  UPDATE app.tenants SET status = 'active' WHERE id = p_tenant AND status = 'provisioning';
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  RETURN v_changed;
END
$$;

-- Opens the tenant's chain as actor system if it is not open yet; answers
-- whether it opened it.
CREATE FUNCTION app.prov_open_tenant_chain(p_tenant uuid, p_request_id text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM app.platform_audit_events e -- audit-reviewed: F-39 provisioning function reads whether the chain is open
    WHERE e.action = 'audit.tenant_chain.opened' AND e.target_id = p_tenant
  ) THEN
    RETURN false;
  END IF;
  PERFORM app.audit_open_tenant_chain(p_tenant, 'system', NULL, p_request_id); -- audit-reviewed: F-39 provisioning function opens the tenant chain as system
  RETURN true;
END
$$;

-- Invitations -----------------------------------------------------------------

-- Whether the platform may invite a tenant admin (D2): only while no one holds
-- an active all-sites tenant_admin grant. An invited admin does not count.
CREATE FUNCTION app.prov_invite_check(p_tenant uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  v_status text;
  v_has_admin boolean;
BEGIN
  SELECT t.status INTO v_status FROM app.tenants t WHERE t.id = p_tenant;
  IF NOT FOUND THEN
    RETURN 'tenant-not-found';
  END IF;
  IF v_status <> 'active' THEN
    RETURN 'tenant-not-active';
  END IF;
  PERFORM pg_catalog.set_config('app.tenant_id', p_tenant::text, true);
  v_has_admin := EXISTS (
    SELECT 1 FROM app.role_grants g
    JOIN app.memberships m ON m.tenant_id = g.tenant_id AND m.person_id = g.person_id
    WHERE g.tenant_id = p_tenant AND g.role = 'tenant_admin' AND g.site_id IS NULL
      AND m.status = 'active');
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
  IF v_has_admin THEN
    RETURN 'tenant-has-admins';
  END IF;
  RETURN 'ok';
END
$$;

-- Writes the person's invited membership (outcome `invited`) or renews an
-- invited one (`renewed`), adds the all-sites tenant_admin grant, and appends
-- both to the tenant's chain as actor system, pointing at the platform row
-- with platform_seq. An active or suspended member cannot exist in a tenant
-- awaiting its first admin (D2); if one does, it raises and writes nothing.
CREATE FUNCTION app.prov_invite_tenant_admin(
  p_tenant uuid, p_person uuid, p_invitation_id uuid, p_invited_until timestamptz,
  p_invited_by uuid, p_account_created boolean, p_request_id text, p_platform_seq bigint,
  p_reason text
) RETURNS TABLE (out_membership_id uuid, out_outcome text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  v_id uuid;
  v_status text;
  v_outcome text;
  v_grant uuid;
BEGIN
  IF p_tenant IS NULL OR p_person IS NULL OR p_invitation_id IS NULL OR p_invited_until IS NULL
     OR p_platform_seq IS NULL OR coalesce(p_request_id, '') = '' THEN
    RAISE EXCEPTION 'tenant, person, invitation, expiry, platform sequence and request ID required'
      USING ERRCODE = 'P0001';
  END IF;
  -- Forced RLS binds the owner too; the audit actor is the system.
  PERFORM pg_catalog.set_config('app.tenant_id', p_tenant::text, true);
  PERFORM pg_catalog.set_config('app.actor_kind', 'system', true);
  PERFORM pg_catalog.set_config('app.actor_id', '', true);
  PERFORM pg_catalog.set_config('app.request_id', p_request_id, true);

  SELECT m.id, m.status INTO v_id, v_status
  FROM app.memberships m WHERE m.tenant_id = p_tenant AND m.person_id = p_person
  FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO app.memberships (tenant_id, person_id, status, invitation_id, invited_until,
      invited_by, account_created)
    VALUES (p_tenant, p_person, 'invited', p_invitation_id, p_invited_until, p_invited_by,
      coalesce(p_account_created, false))
    RETURNING id INTO v_id;
    v_outcome := 'invited';
  ELSIF v_status = 'invited' THEN
    UPDATE app.memberships
    SET invitation_id = p_invitation_id, invited_until = p_invited_until,
        invited_by = p_invited_by, code_voided_at = NULL
    WHERE id = v_id;
    v_outcome := 'renewed';
  ELSE
    RAISE EXCEPTION 'the person is already a member of the tenant'
      USING ERRCODE = 'P0001', HINT = 'humanagi:member-exists';
  END IF;

  INSERT INTO app.role_grants (tenant_id, person_id, role, site_id)
  SELECT p_tenant, p_person, 'tenant_admin', NULL
  WHERE NOT EXISTS (
    SELECT 1 FROM app.role_grants g
    WHERE g.tenant_id = p_tenant AND g.person_id = p_person AND g.role = 'tenant_admin'
      AND g.site_id IS NULL)
  RETURNING id INTO v_grant;

  PERFORM app.audit_append('users.tenant_admin.platform_invited', 'done', NULL, 'membership', v_id, p_reason, -- audit-reviewed: F-39 provisioning function appends the platform invitation to the tenant chain
    pg_catalog.jsonb_build_object('invitation_id', p_invitation_id::text, 'person_id', p_person::text,
      'platform_seq', p_platform_seq::text, 'outcome', v_outcome));
  IF v_grant IS NOT NULL THEN
    PERFORM app.audit_append('users.role_grant.granted', 'done', NULL, 'role_grant', v_grant, NULL, -- audit-reviewed: F-39 provisioning function appends the first admin's grant
      pg_catalog.jsonb_build_object('person_id', p_person::text, 'role', 'tenant_admin',
        'site_id', NULL));
  END IF;

  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
  RETURN QUERY SELECT v_id, v_outcome;
END
$$;

-- Platform audit --------------------------------------------------------------

-- The provisioner's only way onto the platform chain: six provisioning actions,
-- actor system or a person who holds a platform grant, never on behalf of.
CREATE FUNCTION app.prov_platform_audit_append(
  p_action text, p_stage text, p_correlates_seq bigint, p_target_kind text, p_target_id uuid,
  p_reason text, p_details jsonb, p_actor_kind text, p_actor_id uuid, p_request_id text
) RETURNS TABLE (out_seq bigint, out_hash bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('platform.tenant.requested', 'platform.tenant.registered',
       'platform.tenant.created', 'platform.tenant.email_domains_set',
       'platform.tenant_admin.invited', 'platform.person.provisioned') THEN
    RAISE EXCEPTION 'action not allowed for provisioning'
      USING ERRCODE = 'P0001', HINT = 'humanagi:audit-refused';
  END IF;
  IF p_actor_kind = 'system' THEN
    IF p_actor_id IS NOT NULL THEN
      RAISE EXCEPTION 'a system actor has no ID'
        USING ERRCODE = 'P0001', HINT = 'humanagi:audit-refused';
    END IF;
  ELSIF p_actor_kind = 'person' THEN
    IF p_actor_id IS NULL
       OR NOT EXISTS (SELECT 1 FROM app.platform_grants g WHERE g.person_id = p_actor_id) THEN
      RAISE EXCEPTION 'the person holds no platform grant'
        USING ERRCODE = 'P0001', HINT = 'humanagi:audit-refused';
    END IF;
  ELSE
    RAISE EXCEPTION 'actor kind not allowed for provisioning'
      USING ERRCODE = 'P0001', HINT = 'humanagi:audit-refused';
  END IF;
  RETURN QUERY SELECT * FROM app.platform_audit_append(p_action, p_stage, p_correlates_seq, -- audit-reviewed: F-39 provisioning wrapper appends to the platform chain
    p_target_kind, p_target_id, p_reason, p_details, p_actor_kind, p_actor_id, NULL, p_request_id);
END
$$;

-- Grants ----------------------------------------------------------------------

REVOKE ALL ON FUNCTION app.prov_tenants() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.prov_tenant(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.prov_tenant_by_org(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.prov_insert_tenant(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.prov_set_email_domains(uuid, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.prov_set_tenant_active(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.prov_open_tenant_chain(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.prov_invite_check(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.prov_invite_tenant_admin(uuid, uuid, uuid, timestamptz, uuid, boolean, text, bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.prov_platform_audit_append(text, text, bigint, text, uuid, text, jsonb, text, uuid, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app.prov_tenants() TO humanagi_platform, humanagi_provisioner;
GRANT EXECUTE ON FUNCTION app.prov_tenant(uuid) TO humanagi_platform, humanagi_provisioner;
GRANT EXECUTE ON FUNCTION app.prov_tenant_by_org(text) TO humanagi_platform, humanagi_provisioner;
GRANT EXECUTE ON FUNCTION app.prov_insert_tenant(text, text) TO humanagi_platform, humanagi_provisioner;
GRANT EXECUTE ON FUNCTION app.prov_set_email_domains(uuid, text[]) TO humanagi_platform, humanagi_provisioner;
GRANT EXECUTE ON FUNCTION app.prov_set_tenant_active(uuid) TO humanagi_platform, humanagi_provisioner;
GRANT EXECUTE ON FUNCTION app.prov_open_tenant_chain(uuid, text) TO humanagi_platform, humanagi_provisioner;
GRANT EXECUTE ON FUNCTION app.prov_invite_check(uuid) TO humanagi_platform, humanagi_provisioner;
GRANT EXECUTE ON FUNCTION app.prov_invite_tenant_admin(uuid, uuid, uuid, timestamptz, uuid, boolean, text, bigint, text)
  TO humanagi_platform, humanagi_provisioner;
GRANT EXECUTE ON FUNCTION app.prov_platform_audit_append(text, text, bigint, text, uuid, text, jsonb, text, uuid, text)
  TO humanagi_platform, humanagi_provisioner;
GRANT EXECUTE ON FUNCTION app.upsert_person(text, text, text) TO humanagi_provisioner;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
