-- Users, roles and sites admin (F-31, Technical Plan §2; design
-- docs/designs/F-31-users-roles-sites.md). Invitation state on memberships,
-- the RESTRICT site key, the last-tenant-admin trigger, the tenant's email
-- domains, and the functions the API calls. T2 relaxations are recorded in the
-- ADR-0037 note.
-- migrate:up
SET LOCAL ROLE humanagi_owner;

-- Validating the new foreign keys reads tenant rows as the owner, which forced
-- row-level security refuses without a tenant context. FORCE is lifted for the
-- structural changes below and restored before the functions, all inside this
-- migration's single transaction, so no other session ever sees it lifted.
ALTER TABLE app.memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE app.role_grants NO FORCE ROW LEVEL SECURITY;
ALTER TABLE app.sites NO FORCE ROW LEVEL SECURITY;

-- Invitation state on memberships (§2) ----------------------------------------

ALTER TABLE app.memberships
  ADD COLUMN invitation_id uuid,
  ADD COLUMN invited_until timestamptz,
  ADD COLUMN invited_by uuid REFERENCES app.persons (id),
  ADD COLUMN account_created boolean NOT NULL DEFAULT false,
  ADD COLUMN code_voided_at timestamptz;

-- A row inserted without invitation columns is an active membership.
ALTER TABLE app.memberships ALTER COLUMN status SET DEFAULT 'active';

-- Invited exactly when an invitation is pending. NOT VALID: rows written before
-- F-31 (none in production; leftovers of earlier test runs in dev) are not
-- checked, every row written from now on is.
ALTER TABLE app.memberships ADD CONSTRAINT memberships_invitation CHECK (
  (status = 'invited') = (invitation_id IS NOT NULL)
  AND (invitation_id IS NULL) = (invited_until IS NULL)
) NOT VALID;

CREATE INDEX memberships_invited_until ON app.memberships (tenant_id, invited_until)
  WHERE status = 'invited';

-- The tenant's email domains (decision 19), written only by the provisioning
-- commands as humanagi_platform (which holds UPDATE on app.tenants).
ALTER TABLE app.tenants ADD COLUMN email_domains text[] NOT NULL DEFAULT '{}';

-- A site with grants cannot be deleted (decision 5). F-03 named its key
-- role_grants_tenant_id_site_id_fkey; dropping it by name fails loudly if not.
ALTER TABLE app.role_grants DROP CONSTRAINT role_grants_tenant_id_site_id_fkey;
ALTER TABLE app.role_grants ADD CONSTRAINT role_grants_site
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id) ON DELETE RESTRICT;

ALTER TABLE app.memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE app.role_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE app.sites FORCE ROW LEVEL SECURITY;

-- The last active tenant admin (decision 4, §2) --------------------------------
-- A deferred constraint trigger: at commit, after any change that removes,
-- demotes or suspends a tenant admin, the tenant must still have an active
-- all-sites tenant_admin. The advisory lock is taken before counting, so of two
-- concurrent transactions the second waits and, under READ COMMITTED, counts
-- with the first's commit. SECURITY INVOKER: inside a tenant transaction it
-- runs as humanagi_tenant_rw under row-level security, which shows it exactly
-- the tenant's rows it counts.
CREATE FUNCTION app.guard_last_tenant_admin() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_tenant uuid := OLD.tenant_id;
  v_relevant boolean;
  v_left integer;
BEGIN
  IF TG_TABLE_NAME = 'role_grants' THEN
    v_relevant := OLD.role = 'tenant_admin'
      AND (TG_OP = 'DELETE' OR NEW.role <> 'tenant_admin' OR NEW.site_id IS NOT NULL
           OR NEW.person_id <> OLD.person_id);
  ELSIF TG_OP = 'UPDATE' THEN
    -- A membership leaving `active` matters only for a tenant admin. A deleted
    -- membership needs no check here: its grants cascade, and the grant
    -- trigger checks the tenant_admin one.
    v_relevant := OLD.status = 'active' AND NEW.status <> 'active'
      AND EXISTS (SELECT 1 FROM app.role_grants g
                  WHERE g.tenant_id = OLD.tenant_id AND g.person_id = OLD.person_id
                    AND g.role = 'tenant_admin' AND g.site_id IS NULL);
  ELSE
    v_relevant := false;
  END IF;
  IF NOT v_relevant THEN
    RETURN NULL;
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'the last-admin check needs READ COMMITTED' USING ERRCODE = 'P0001';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('humanagi.last-admin:' || v_tenant::text, 0));
  SELECT count(*) INTO v_left
  FROM app.role_grants g
  JOIN app.memberships m ON m.tenant_id = g.tenant_id AND m.person_id = g.person_id
  WHERE g.tenant_id = v_tenant AND g.role = 'tenant_admin' AND g.site_id IS NULL
    AND m.status = 'active';
  IF v_left = 0 THEN
    RAISE EXCEPTION 'the tenant would have no active tenant admin'
      USING ERRCODE = 'P0001', HINT = 'humanagi:last-admin';
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER role_grants_last_admin
  AFTER UPDATE OR DELETE ON app.role_grants
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.guard_last_tenant_admin();
CREATE CONSTRAINT TRIGGER memberships_last_admin
  AFTER UPDATE OR DELETE ON app.memberships
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.guard_last_tenant_admin();

-- Functions called inside tenant transactions (humanagi_tenant_rw) -------------
-- Each answers for app.current_tenant() only (within T2).

-- The tenant's people: name and email for every person with a membership here.
CREATE FUNCTION app.tenant_people()
RETURNS TABLE (out_person_id uuid, out_name text, out_email text, out_subject text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT p.id, p.display_name, p.email, p.keycloak_subject
  FROM app.memberships m JOIN app.persons p ON p.id = m.person_id
  WHERE m.tenant_id = app.current_tenant();
$$;
REVOKE EXECUTE ON FUNCTION app.tenant_people() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.tenant_people() TO humanagi_tenant_rw;

-- Ends a member's sessions in the current tenant only (suspend, remove).
CREATE FUNCTION app.session_delete_for_member(p_person uuid) RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM app.console_sessions
    WHERE person_id = p_person AND session_tenant_id = app.current_tenant()
    RETURNING 1)
  SELECT count(*)::integer FROM gone;
$$;
REVOKE EXECUTE ON FUNCTION app.session_delete_for_member(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.session_delete_for_member(uuid) TO humanagi_tenant_rw;

CREATE FUNCTION app.tenant_email_domains() RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT t.email_domains FROM app.tenants t WHERE t.id = app.current_tenant();
$$;
REVOKE EXECUTE ON FUNCTION app.tenant_email_domains() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.tenant_email_domains() TO humanagi_tenant_rw;

-- Keycloak subjects of the current tenant's members, any status (repair step).
CREATE FUNCTION app.tenant_member_subjects() RETURNS TABLE (out_subject text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT p.keycloak_subject
  FROM app.memberships m JOIN app.persons p ON p.id = m.person_id
  WHERE m.tenant_id = app.current_tenant();
$$;
REVOKE EXECUTE ON FUNCTION app.tenant_member_subjects() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.tenant_member_subjects() TO humanagi_tenant_rw;

-- Functions called from the pool (humanagi_api); recorded T2 relaxations -------

-- Whether a person with this email holds a platform grant: one boolean about a
-- person outside the tenant, so a super admin is never invited.
CREATE FUNCTION app.platform_grant_for_email(p_email text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.persons p JOIN app.platform_grants g ON g.person_id = p.id
    WHERE lower(p.email) = lower(p_email));
$$;
REVOKE EXECUTE ON FUNCTION app.platform_grant_for_email(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.platform_grant_for_email(text) TO humanagi_api;

-- Every active tenant and its Keycloak organization, for the repair step only.
CREATE FUNCTION app.repair_tenants() RETURNS TABLE (out_tenant_id uuid, out_org_id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT t.id, t.keycloak_org_id FROM app.tenants t WHERE t.status = 'active' ORDER BY t.id;
$$;
REVOKE EXECUTE ON FUNCTION app.repair_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.repair_tenants() TO humanagi_api;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
