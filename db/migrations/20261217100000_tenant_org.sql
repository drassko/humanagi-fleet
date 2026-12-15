-- The current tenant's Keycloak organization ID (F-31, Technical Plan §4): the
-- invitation routes pass it to the provisioning broker. Added in the F-31
-- build (phase 5): the users_sites migration had no tenant-scoped way to read
-- it. Within T2: it answers for app.current_tenant() only.
-- migrate:up
SET LOCAL ROLE humanagi_owner;

CREATE FUNCTION app.tenant_org_id() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT t.keycloak_org_id FROM app.tenants t WHERE t.id = app.current_tenant();
$$;
REVOKE EXECUTE ON FUNCTION app.tenant_org_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.tenant_org_id() TO humanagi_tenant_rw;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
