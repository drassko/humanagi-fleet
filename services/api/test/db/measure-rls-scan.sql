-- One-off measurement (F-03): the cost of the tenant policy on a tenant-wide
-- select, with 200,000 sites across 20 tenants and with 200,000 sites in one
-- tenant (a single-tenant install). Not run in CI. Each case runs in its own
-- transaction and rolls back, so the database is unchanged afterwards.
-- Run by hand from the repository root (synthetic data):
--   docker compose --project-directory deploy/compose exec -T postgres \
--     psql -U postgres -d "$POSTGRES_DB" -X -f - < services/api/test/db/measure-rls-scan.sql
-- Expected: app.current_tenant() appears once, in an InitPlan, never in a
-- per-row filter. The results go into the F-03 design's build notes.
\set ON_ERROR_STOP on
\timing off

\echo '=== Case 1: 200,000 sites across 20 tenants ==='
BEGIN;
INSERT INTO app.tenants (name, keycloak_org_id)
  SELECT 'Measure tenant ' || g, 'measure-' || g FROM generate_series(1, 20) g;
INSERT INTO app.sites (tenant_id, name, timezone)
  SELECT t.id, 'Site ' || g, 'UTC'
  FROM app.tenants t CROSS JOIN generate_series(1, 10000) g
  WHERE t.keycloak_org_id LIKE 'measure-%';
ANALYZE app.sites;
SELECT id AS tenant FROM app.tenants WHERE keycloak_org_id = 'measure-1' \gset
\echo '--- as humanagi_tenant_rw, tenant set, policy applied:'
SET LOCAL ROLE humanagi_tenant_rw;
SELECT set_config('app.tenant_id', :'tenant', true) \g /dev/null
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM app.sites;
RESET ROLE;
\echo '--- as postgres (no RLS), explicit WHERE tenant_id:'
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM app.sites WHERE tenant_id = :'tenant';
ROLLBACK;

\echo '=== Case 2: 200,000 sites in one tenant ==='
BEGIN;
INSERT INTO app.tenants (name, keycloak_org_id) VALUES ('Measure single tenant', 'measure-single');
INSERT INTO app.sites (tenant_id, name, timezone)
  SELECT t.id, 'Site ' || g, 'UTC'
  FROM app.tenants t CROSS JOIN generate_series(1, 200000) g
  WHERE t.keycloak_org_id = 'measure-single';
ANALYZE app.sites;
SELECT id AS tenant FROM app.tenants WHERE keycloak_org_id = 'measure-single' \gset
\echo '--- as humanagi_tenant_rw, tenant set, policy applied:'
SET LOCAL ROLE humanagi_tenant_rw;
SELECT set_config('app.tenant_id', :'tenant', true) \g /dev/null
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM app.sites;
RESET ROLE;
\echo '--- as postgres (no RLS), explicit WHERE tenant_id:'
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM app.sites WHERE tenant_id = :'tenant';
ROLLBACK;
