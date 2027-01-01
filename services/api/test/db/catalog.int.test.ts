// Catalog and role checks (F-03, CUJ 1): every tenant table is protected, every
// object in schema app has the right owner and grants, and no role has more
// rights than designed. Reads pg_catalog as the superuser.
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/index.js";
import { connect, dbConfig } from "./support/connections.js";

interface Gap {
  object: string;
  gap: string;
}

const RUNTIME_ROLES =
  "('humanagi_api', 'humanagi_tenant_rw', 'humanagi_platform', 'humanagi_provisioner', 'humanagi_robot_link', 'humanagi_robot_link_rw', 'humanagi_ingest', 'humanagi_ingest_rw', 'humanagi_worker', 'humanagi_worker_rw')";

/**
 * Tenant tables robot-link writes (F-08), and F-18a's: dispatched runs, deliveries
 * and their files, map registries. Their policy also names humanagi_robot_link_rw.
 */
const ROBOT_LINK_TABLES =
  "('robot_presence', 'commands', 'telemetry_samples', 'robot_state_changes', 'robot_events', 'mission_runs', 'deliveries', 'delivery_files', 'robot_map_registries')";

/** Tenant tables ingest writes (F-12 §5), those it reads to resolve a run's kit (§3), and the offered files it serves (F-18a): their policy also names humanagi_ingest_rw. */
const INGEST_TABLES =
  "('mission_runs', 'run_manifests', 'captures', 'run_skips', 'upload_files', 'upload_chunks', 'upload_refusals', 'analysis_ready', 'robots', 'sensor_attachments', 'sensor_platform_assignments', 'deliveries', 'delivery_files', 'robot_map_registries')";

/**
 * Tenant tables the worker's tenant role reaches (F-20a; the map tables from
 * F-13 P4; the editor's tables the publish and import commits write, F-15a
 * plan item 1): their policy also names humanagi_worker_rw.
 */
const WORKER_TABLES =
  "('jobs', 'site_maps', 'maps', 'map_bases', 'map_versions', 'route_nodes', 'route_edges', 'map_imports', 'map_grids', 'site_map_periods', 'map_version_extras', 'map_drafts', 'map_zones', 'map_notes', 'map_publishes', 'map_pois', 'route_travel_tables', 'route_plans')";

/**
 * Tables with a tenant_id that are not tenant tables: app.job_slots, ADR-0051's
 * recorded relaxation of T2 (checked by its own test), and test-only tables
 * named zz_test_* that only the test harness creates (F-20a RV6).
 */
const TENANT_TABLES = `
  SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity
  FROM pg_catalog.pg_class c
  WHERE c.relnamespace = 'app'::regnamespace
    AND c.relkind IN ('r', 'p')
    AND c.relname <> 'job_slots'
    AND c.relname NOT LIKE 'zz\\_test\\_%'
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
    )`;

/**
 * Returns every gap between the catalog and the F-03 rules. Must run inside a
 * transaction that the caller rolls back: it creates a temporary reference
 * policy to compare policy expressions in PostgreSQL's own printed form.
 */
async function findCatalogGaps(c: pg.Client): Promise<Gap[]> {
  await c.query("CREATE TEMP TABLE zz_policy_reference (tenant_id uuid)");
  await c.query(
    "CREATE POLICY reference ON zz_policy_reference USING (tenant_id = (SELECT app.current_tenant())) WITH CHECK (tenant_id = (SELECT app.current_tenant()))",
  );
  await c.query("SET LOCAL search_path = pg_catalog");
  const reference = await c.query<{ qual: string; with_check: string }>(
    "SELECT pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS with_check FROM pg_policy WHERE polrelid = 'pg_temp.zz_policy_reference'::regclass",
  );
  const ref = reference.rows[0];
  if (!ref) throw new Error("Reference policy not found");

  const queries: [string, unknown[]][] = [
    // Tenant tables: forced RLS, exactly one standard policy, an index led by tenant_id.
    [
      `WITH t AS (${TENANT_TABLES})
       SELECT 'app.' || relname AS object, 'row-level security not enabled' AS gap FROM t WHERE NOT relrowsecurity
       UNION ALL
       SELECT 'app.' || relname, 'row-level security not forced' FROM t WHERE NOT relforcerowsecurity
       UNION ALL
       SELECT 'app.' || relname, 'no tenant_isolation policy' FROM t
       WHERE NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = t.oid AND p.polname = 'tenant_isolation')
       UNION ALL
       SELECT 'app.' || t.relname, 'unexpected policy ' || p.polname FROM t
       JOIN pg_policy p ON p.polrelid = t.oid WHERE p.polname <> 'tenant_isolation'
       UNION ALL
       SELECT 'app.' || t.relname, 'tenant_isolation is not a permissive policy for all commands' FROM t
       JOIN pg_policy p ON p.polrelid = t.oid AND p.polname = 'tenant_isolation'
       WHERE p.polcmd <> '*' OR NOT p.polpermissive
       UNION ALL
       SELECT 'app.' || t.relname, 'tenant_isolation does not apply to exactly its designed roles' FROM t
       JOIN pg_policy p ON p.polrelid = t.oid AND p.polname = 'tenant_isolation'
       WHERE (SELECT array_agg(r ORDER BY r) FROM unnest(p.polroles) r)
             IS DISTINCT FROM
             (SELECT array_agg(oid ORDER BY oid) FROM pg_roles
              WHERE rolname IN ('humanagi_tenant_rw', 'humanagi_owner')
                 OR (rolname = 'humanagi_robot_link_rw' AND t.relname IN ${ROBOT_LINK_TABLES})
                 OR (rolname = 'humanagi_ingest_rw' AND t.relname IN ${INGEST_TABLES})
                 OR (rolname = 'humanagi_worker_rw' AND t.relname IN ${WORKER_TABLES}))
       UNION ALL
       SELECT 'app.' || t.relname, 'tenant_isolation expression is not tenant_id = (SELECT app.current_tenant())' FROM t
       JOIN pg_policy p ON p.polrelid = t.oid AND p.polname = 'tenant_isolation'
       WHERE pg_get_expr(p.polqual, p.polrelid) IS DISTINCT FROM $1
          OR pg_get_expr(p.polwithcheck, p.polrelid) IS DISTINCT FROM $2
       UNION ALL
       SELECT 'app.' || relname, 'no index whose first column is tenant_id' FROM t
       WHERE NOT EXISTS (
         SELECT 1 FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = 'tenant_id'
         WHERE i.indrelid = t.oid AND i.indkey[0] = a.attnum
       )`,
      [ref.qual, ref.with_check],
    ],
    // Ownership: the schema and everything in it belong to humanagi_owner.
    [
      `SELECT 'schema app' AS object, 'not owned by humanagi_owner' AS gap FROM pg_namespace
       WHERE nspname = 'app' AND nspowner <> 'humanagi_owner'::regrole
       UNION ALL
       SELECT 'app.' || relname, 'not owned by humanagi_owner' FROM pg_class
       WHERE relnamespace = 'app'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
         AND relowner <> 'humanagi_owner'::regrole
       UNION ALL
       SELECT 'app.' || proname || '()', 'not owned by humanagi_owner' FROM pg_proc
       WHERE pronamespace = 'app'::regnamespace AND proowner <> 'humanagi_owner'::regrole`,
      [],
    ],
    // Nothing in app is granted to PUBLIC. A function with no ACL is executable by PUBLIC.
    [
      `SELECT 'schema app' AS object, 'grants ' || a.privilege_type || ' to PUBLIC' AS gap
       FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = 'app' AND a.grantee = 0
       UNION ALL
       SELECT 'app.' || c.relname, 'grants ' || a.privilege_type || ' to PUBLIC'
       FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace = 'app'::regnamespace AND a.grantee = 0
       UNION ALL
       SELECT 'app.' || p.proname || '()', 'EXECUTE granted to PUBLIC (default privileges)'
       FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proacl IS NULL
       UNION ALL
       SELECT 'app.' || p.proname || '()', 'grants ' || a.privilege_type || ' to PUBLIC'
       FROM pg_proc p, aclexplode(p.proacl) a WHERE p.pronamespace = 'app'::regnamespace AND a.grantee = 0`,
      [],
    ],
    // Runtime roles: no TRUNCATE, REFERENCES or TRIGGER; api and platform nothing on tenant tables.
    [
      `SELECT 'app.' || c.relname AS object, r.rolname || ' has ' || a.privilege_type AS gap
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace AND r.rolname IN ${RUNTIME_ROLES}
         AND a.privilege_type IN ('TRUNCATE', 'REFERENCES', 'TRIGGER')
       UNION ALL
       SELECT 'app.' || t.relname, r.rolname || ' has ' || a.privilege_type || ' on a tenant table'
       FROM (${TENANT_TABLES}) t
       JOIN pg_class c ON c.oid = t.oid
       CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE r.rolname IN ('humanagi_api', 'humanagi_platform', 'humanagi_provisioner', 'humanagi_robot_link', 'humanagi_ingest', 'humanagi_worker')
       UNION ALL
       SELECT 'app.' || t.relname, 'humanagi_robot_link_rw has ' || a.privilege_type || ' on a table it does not write'
       FROM (${TENANT_TABLES}) t
       JOIN pg_class c ON c.oid = t.oid
       CROSS JOIN LATERAL aclexplode(c.relacl) a
       WHERE a.grantee = 'humanagi_robot_link_rw'::regrole AND t.relname NOT IN ${ROBOT_LINK_TABLES}
       UNION ALL
       SELECT 'app.' || t.relname, 'humanagi_ingest_rw has ' || a.privilege_type || ' on a table it does not use'
       FROM (${TENANT_TABLES}) t
       JOIN pg_class c ON c.oid = t.oid
       CROSS JOIN LATERAL aclexplode(c.relacl) a
       WHERE a.grantee = 'humanagi_ingest_rw'::regrole AND t.relname NOT IN ${INGEST_TABLES}
       UNION ALL
       SELECT 'app.' || t.relname, 'humanagi_worker_rw has ' || a.privilege_type || ' on a table outside its designed set'
       FROM (${TENANT_TABLES}) t
       JOIN pg_class c ON c.oid = t.oid
       CROSS JOIN LATERAL aclexplode(c.relacl) a
       WHERE a.grantee = 'humanagi_worker_rw'::regrole AND t.relname NOT IN ${WORKER_TABLES}`,
      [],
    ],
    // SECURITY DEFINER functions: fixed search_path; owner neither superuser nor BYPASSRLS.
    [
      `SELECT 'app.' || p.proname || '()' AS object, 'SECURITY DEFINER without a fixed search_path' AS gap
       FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.prosecdef
         AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) cfg WHERE cfg LIKE 'search_path=%')
       UNION ALL
       SELECT 'app.' || p.proname || '()', 'SECURITY DEFINER owned by a superuser or BYPASSRLS role'
       FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
       WHERE p.pronamespace = 'app'::regnamespace AND p.prosecdef AND (r.rolsuper OR r.rolbypassrls)`,
      [],
    ],
    // The five roles.
    [
      `WITH expected(rolname, may_login) AS (
         VALUES ('humanagi_owner', false), ('humanagi_tenant_rw', false),
                ('humanagi_api', true), ('humanagi_platform', true), ('humanagi_provisioner', true),
                ('humanagi_robot_gateway', false), ('humanagi_robot_link_rw', false),
                ('humanagi_robot_link', true), ('humanagi_ingest_rw', false), ('humanagi_ingest', true),
                ('humanagi_worker_rw', false), ('humanagi_worker', true))
       SELECT 'role ' || e.rolname AS object, 'missing' AS gap
       FROM expected e LEFT JOIN pg_roles r USING (rolname) WHERE r.oid IS NULL
       UNION ALL
       SELECT 'role ' || r.rolname, 'has SUPERUSER, BYPASSRLS, CREATEROLE or CREATEDB'
       FROM pg_roles r JOIN expected e USING (rolname)
       WHERE r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb
       UNION ALL
       SELECT 'role ' || r.rolname, 'can log in'
       FROM pg_roles r JOIN expected e USING (rolname) WHERE NOT e.may_login AND r.rolcanlogin
       UNION ALL
       SELECT 'role humanagi_api', 'not a member of humanagi_tenant_rw with INHERIT FALSE, SET TRUE'
       WHERE NOT EXISTS (
         SELECT 1 FROM pg_auth_members m
         WHERE m.roleid = 'humanagi_tenant_rw'::regrole AND m.member = 'humanagi_api'::regrole
           AND NOT m.inherit_option AND m.set_option)
       UNION ALL
       SELECT 'role ' || r.rolname, 'member of humanagi_tenant_rw with INHERIT TRUE'
       FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
       WHERE m.roleid = 'humanagi_tenant_rw'::regrole AND m.inherit_option
       UNION ALL
       SELECT 'role humanagi_robot_link', 'not a member of humanagi_robot_link_rw with INHERIT FALSE, SET TRUE'
       WHERE NOT EXISTS (
         SELECT 1 FROM pg_auth_members m
         WHERE m.roleid = 'humanagi_robot_link_rw'::regrole AND m.member = 'humanagi_robot_link'::regrole
           AND NOT m.inherit_option AND m.set_option)
       UNION ALL
       SELECT 'role humanagi_robot_link', 'not a member of humanagi_robot_gateway with INHERIT TRUE'
       WHERE NOT EXISTS (
         SELECT 1 FROM pg_auth_members m
         WHERE m.roleid = 'humanagi_robot_gateway'::regrole AND m.member = 'humanagi_robot_link'::regrole
           AND m.inherit_option)
       UNION ALL
       SELECT 'role ' || r.rolname, 'member of humanagi_tenant_rw (robot-link must not reach api''s tenant role)'
       FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
       WHERE m.roleid = 'humanagi_tenant_rw'::regrole AND r.rolname IN ('humanagi_robot_link', 'humanagi_robot_link_rw')
       UNION ALL
       SELECT 'role humanagi_ingest', 'not a member of humanagi_ingest_rw with INHERIT FALSE, SET TRUE'
       WHERE NOT EXISTS (
         SELECT 1 FROM pg_auth_members m
         WHERE m.roleid = 'humanagi_ingest_rw'::regrole AND m.member = 'humanagi_ingest'::regrole
           AND NOT m.inherit_option AND m.set_option)
       UNION ALL
       SELECT 'role humanagi_ingest', 'not a member of humanagi_robot_gateway with INHERIT TRUE, SET FALSE'
       WHERE NOT EXISTS (
         SELECT 1 FROM pg_auth_members m
         WHERE m.roleid = 'humanagi_robot_gateway'::regrole AND m.member = 'humanagi_ingest'::regrole
           AND m.inherit_option AND NOT m.set_option)
       UNION ALL
       SELECT 'role ' || r.rolname, 'member of humanagi_tenant_rw or humanagi_robot_link_rw (ingest reaches only its own tenant role)'
       FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
       WHERE m.roleid IN ('humanagi_tenant_rw'::regrole, 'humanagi_robot_link_rw'::regrole)
         AND r.rolname IN ('humanagi_ingest', 'humanagi_ingest_rw')
       UNION ALL
       SELECT 'role humanagi_worker', 'not a member of humanagi_worker_rw with INHERIT FALSE, SET TRUE'
       WHERE NOT EXISTS (
         SELECT 1 FROM pg_auth_members m
         WHERE m.roleid = 'humanagi_worker_rw'::regrole AND m.member = 'humanagi_worker'::regrole
           AND NOT m.inherit_option AND m.set_option)
       UNION ALL
       SELECT 'role ' || r.rolname, 'member of another service''s tenant role (the worker reaches only its own)'
       FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
       WHERE m.roleid IN ('humanagi_tenant_rw'::regrole, 'humanagi_robot_link_rw'::regrole, 'humanagi_ingest_rw'::regrole)
         AND r.rolname IN ('humanagi_worker', 'humanagi_worker_rw')`,
      [],
    ],
  ];

  const gaps: Gap[] = [];
  for (const [sql, params] of queries) {
    const result = await c.query<Gap>(sql, params);
    gaps.push(...result.rows);
  }
  return gaps;
}

describe("catalog and roles", () => {
  let superuser: pg.Client;

  beforeAll(async () => {
    superuser = await connect("postgres");
  });

  afterAll(async () => {
    await superuser.end();
  });

  it("finds no gaps", async () => {
    await superuser.query("BEGIN");
    try {
      expect(await findCatalogGaps(superuser)).toEqual([]);
    } finally {
      await superuser.query("ROLLBACK");
    }
  });

  it("names an unprotected tenant table (CUJ 1)", async () => {
    await superuser.query("BEGIN");
    try {
      await superuser.query("SET LOCAL ROLE humanagi_owner");
      await superuser.query("CREATE TABLE app.zz_unprotected (tenant_id uuid)");
      await superuser.query("RESET ROLE");
      const gaps = (await findCatalogGaps(superuser)).filter(
        (g) => g.object === "app.zz_unprotected",
      );
      expect(gaps.map((g) => g.gap).sort()).toEqual([
        "no index whose first column is tenant_id",
        "no tenant_isolation policy",
        "row-level security not enabled",
        "row-level security not forced",
      ]);
    } finally {
      await superuser.query("ROLLBACK");
    }
  });

  // The audit log (F-05, plan item 11): exact grants, ALWAYS triggers, and each
  // audit function's security, settings and EXECUTE grants.
  it("grants on the audit tables are exactly the designed reads", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace
         AND c.relname IN ('audit_events', 'audit_heads', 'platform_audit_events', 'platform_audit_head')
         AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    expect(result.rows.map((r) => r.grant)).toEqual([
      "audit_events:humanagi_tenant_rw:SELECT",
      "platform_audit_events:humanagi_api:SELECT",
      "platform_audit_events:humanagi_platform:SELECT",
    ]);
  });

  // F-04 (plan item 6): the three platform tables are reachable only through
  // definer functions, except humanagi_platform's grants on platform_grants.
  it("grants on the F-04 tables are exactly the designed ones", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace
         AND c.relname IN ('console_sessions', 'platform_grants', 'person_settings', 'tenants', 'persons')
         AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    expect(result.rows.map((r) => r.grant)).toEqual([
      "persons:humanagi_platform:INSERT",
      "persons:humanagi_platform:SELECT",
      "persons:humanagi_platform:UPDATE",
      "platform_grants:humanagi_platform:INSERT",
      "platform_grants:humanagi_platform:SELECT",
      "tenants:humanagi_platform:INSERT",
      "tenants:humanagi_platform:SELECT",
      "tenants:humanagi_platform:UPDATE",
    ]);
  });

  it("every F-04 function is a definer with a fixed search_path and its designed grants", async () => {
    const result = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace
         AND p.proname IN ('upsert_person', 'person_code_used', 'tenant_summary', 'platform_grant_of',
           'session_create', 'session_get', 'session_touch', 'session_delete', 'session_sweep',
           'session_delete_by_person', 'session_person', 'settings_get', 'settings_put',
           'provision_tenant_admin')
       ORDER BY p.proname`,
    );
    const api = { prosecdef: true, search_path: true, grantees: ["humanagi_api"] };
    const platformOnly = { prosecdef: true, search_path: true, grantees: ["humanagi_platform"] };
    expect(Object.fromEntries(result.rows.map(({ proname, ...rest }) => [proname, rest]))).toEqual({
      person_code_used: api,
      platform_grant_of: api,
      provision_tenant_admin: platformOnly,
      session_create: api,
      session_delete: api,
      session_delete_by_person: platformOnly,
      session_get: api,
      session_person: api,
      session_sweep: api,
      session_touch: api,
      settings_get: api,
      settings_put: api,
      tenant_summary: api,
      upsert_person: {
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_api", "humanagi_platform", "humanagi_provisioner"],
      },
    });
  });

  // F-39 (plan item 8): the provisioning functions, and the provisioner's
  // exact rights: these functions and upsert_person, no table privileges.
  it("every F-39 function is a definer with a fixed search_path and its designed grants", async () => {
    const result = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace AND p.proname LIKE 'prov\\_%'
       ORDER BY p.proname`,
    );
    const both = {
      prosecdef: true,
      search_path: true,
      grantees: ["humanagi_platform", "humanagi_provisioner"],
    };
    expect(Object.fromEntries(result.rows.map(({ proname, ...rest }) => [proname, rest]))).toEqual({
      prov_insert_tenant: both,
      prov_invite_check: both,
      prov_invite_tenant_admin: both,
      prov_open_tenant_chain: both,
      prov_platform_audit_append: both,
      prov_set_email_domains: both,
      prov_set_tenant_active: both,
      prov_tenant: both,
      prov_tenant_by_org: both,
      prov_tenants: both,
    });
  });

  // F-07 (plan item 10): the robot tables' grants (no DELETE; the model
  // catalogue read-only), and the one cross-tenant read for the gateway role.
  it("grants on the F-07 tables are exactly the designed ones", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace
         AND c.relname IN ('robot_models', 'robots', 'robot_certificates', 'robot_enrollment_tokens')
         AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    const rw = (t: string) =>
      ["INSERT", "SELECT", "UPDATE"].map((p) => `${t}:humanagi_tenant_rw:${p}`);
    expect(result.rows.map((r) => r.grant)).toEqual([
      ...rw("robot_certificates"),
      ...rw("robot_enrollment_tokens"),
      // F-11: the descriptor import checks a kit type's robot models.
      "robot_models:humanagi_platform:SELECT",
      "robot_models:humanagi_tenant_rw:SELECT",
      // F-12: ingest reads a robot to resolve its run's kit.
      "robots:humanagi_ingest_rw:SELECT",
      ...rw("robots"),
    ]);
  });

  // F-11 (Technical Plan §4): the sensor catalogue, units, kits, assignments and attachments.
  it("grants on the F-11 tables are exactly the designed ones", async () => {
    const tables = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace AND c.relname LIKE 'sensor\\_%'
         AND r.rolname <> 'humanagi_owner'`,
    );
    const platformRw = (t: string) =>
      ["INSERT", "SELECT"].map((p) => `${t}:humanagi_platform:${p}`);
    expect(tables.rows.map((r) => r.grant).sort()).toEqual([
      // F-12: ingest resolves a run's kit, slot and output (design §3).
      "sensor_attachments:humanagi_ingest_rw:SELECT",
      "sensor_attachments:humanagi_tenant_rw:SELECT",
      "sensor_descriptors:humanagi_ingest_rw:SELECT",
      ...platformRw("sensor_descriptors"),
      "sensor_descriptors:humanagi_tenant_rw:SELECT",
      "sensor_platform_assignments:humanagi_ingest_rw:SELECT",
      "sensor_platform_assignments:humanagi_tenant_rw:SELECT",
      ...platformRw("sensor_platform_unit_members"),
      ...platformRw("sensor_platform_units"),
      ...platformRw("sensor_units"),
    ]);
    const columns = await superuser.query<{ grant: string }>(
      `SELECT c.relname || '.' || at.attname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_attribute at JOIN pg_class c ON c.oid = at.attrelid
       CROSS JOIN LATERAL aclexplode(at.attacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace AND c.relname LIKE 'sensor\\_%'`,
    );
    expect(columns.rows.map((r) => r.grant).sort()).toEqual([
      "sensor_platform_unit_members.released_at:humanagi_platform:UPDATE",
      "sensor_platform_units.retired_at:humanagi_platform:UPDATE",
      "sensor_units.retired_at:humanagi_platform:UPDATE",
    ]);
  });

  it("the F-11 functions are definers with a fixed search_path and their designed grants", async () => {
    const result = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace
         AND (p.proname LIKE 'sensor\\_%' OR p.proname LIKE '%sensor\\_kit')
       ORDER BY p.proname`,
    );
    expect(result.rows).toEqual([
      {
        proname: "attach_sensor_kit",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_tenant_rw"],
      },
      {
        proname: "detach_sensor_kit",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_tenant_rw"],
      },
      {
        proname: "platform_assign_sensor_kit",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_platform"],
      },
      {
        proname: "platform_withdraw_sensor_kit",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_platform"],
      },
      {
        proname: "sensor_attachments_end_on_retire",
        prosecdef: true,
        search_path: true,
        grantees: [],
      },
      {
        proname: "sensor_attachments_refuse_reopen",
        prosecdef: false,
        search_path: true,
        grantees: [],
      },
      { proname: "sensor_check_anchor", prosecdef: true, search_path: true, grantees: [] },
      {
        proname: "sensor_descriptors_refuse_change",
        prosecdef: false,
        search_path: true,
        grantees: [],
      },
      {
        proname: "sensor_members_refuse_while_held",
        prosecdef: false,
        search_path: true,
        grantees: [],
      },
    ]);
    for (const fn of ["platform_assign_sensor_kit", "platform_withdraw_sensor_kit"]) {
      const provisioner = await superuser.query<{ ok: boolean }>(
        `SELECT has_function_privilege('humanagi_provisioner', p.oid, 'EXECUTE') AS ok
         FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname = $1`,
        [fn],
      );
      expect(provisioner.rows[0]?.ok, fn).toBe(false);
    }
  });

  it("app.robot_current_certificates is a definer for humanagi_robot_gateway only", async () => {
    const result = await superuser.query<{
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace AND p.proname = 'robot_current_certificates'`,
    );
    expect(result.rows).toEqual([
      { prosecdef: true, search_path: true, grantees: ["humanagi_robot_gateway"] },
    ]);
    const role = await superuser.query<{ privileges: string[] }>(
      `SELECT coalesce(array_agg(c.relname || ':' || a.privilege_type ORDER BY 1), '{}') AS privileges
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
       WHERE c.relnamespace = 'app'::regnamespace AND a.grantee = 'humanagi_robot_gateway'::regrole`,
    );
    expect(role.rows[0]?.privileges).toEqual([]);
  });

  // F-08: robot-link's presence, command and telemetry tables and its cross-tenant functions.
  it("grants on app.robot_presence are exactly the designed ones", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.oid = 'app.robot_presence'::regclass AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    expect(result.rows.map((r) => r.grant)).toEqual([
      "humanagi_robot_link_rw:INSERT",
      "humanagi_robot_link_rw:SELECT",
      "humanagi_robot_link_rw:UPDATE",
      "humanagi_tenant_rw:SELECT",
    ]);
  });

  // F-10 (Technical Plan §2): presence v2, all nullable, and the latest-command index.
  it("app.robot_presence has the presence v2 columns, all nullable", async () => {
    const result = await superuser.query<{ attname: string; attnotnull: boolean }>(
      `SELECT attname, attnotnull FROM pg_attribute
       WHERE attrelid = 'app.robot_presence'::regclass AND attnum > 0 AND NOT attisdropped
         AND attname = ANY($1::text[])
       ORDER BY attname`,
      [
        [
          "allowed_commands",
          "charging",
          "error_message",
          "error_reason",
          "error_reset_required",
          "maintenance_reason",
          "mission_name",
          "progress_reached",
          "progress_total",
          "state_changed_at",
          "supported_commands",
        ],
      ],
    );
    expect(result.rows).toHaveLength(11);
    expect(result.rows.every((r) => !r.attnotnull)).toBe(true);
  });

  it("app.commands has the index for the latest command per verb", async () => {
    const result = await superuser.query<{ def: string }>(
      "SELECT indexdef AS def FROM pg_indexes WHERE schemaname = 'app' AND indexname = 'commands_robot_verb'",
    );
    expect(result.rows[0]?.def).toContain("(tenant_id, robot_id, verb, created_at DESC)");
  });

  it("grants on app.commands are exactly the designed ones (no UPDATE for api, no DELETE)", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.oid = 'app.commands'::regclass AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    expect(result.rows.map((r) => r.grant)).toEqual([
      // F-18a: robot-link inserts the dispatch command when a delivery is written.
      "humanagi_robot_link_rw:INSERT",
      "humanagi_robot_link_rw:SELECT",
      "humanagi_robot_link_rw:UPDATE",
      "humanagi_tenant_rw:INSERT",
      "humanagi_tenant_rw:SELECT",
    ]);
  });

  it("grants on app.telemetry_samples are exactly the designed ones (insert-only)", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.oid = 'app.telemetry_samples'::regclass AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    expect(result.rows.map((r) => r.grant)).toEqual([
      "humanagi_robot_link_rw:INSERT",
      "humanagi_tenant_rw:SELECT",
    ]);
  });

  // Spike A (build notes, phase 1): 1-day chunks; no compression and no
  // background jobs, because TimescaleDB refuses both here; the prune function
  // keeps 90 days.
  it("app.telemetry_samples is a hypertable with 1-day chunks and no jobs", async () => {
    const dims = await superuser.query<{ interval: string }>(
      `SELECT time_interval::text AS interval FROM timescaledb_information.dimensions
       WHERE hypertable_schema = 'app' AND hypertable_name = 'telemetry_samples'`,
    );
    expect(dims.rows).toEqual([{ interval: "1 day" }]);
    const jobs = await superuser.query(
      `SELECT 1 FROM timescaledb_information.jobs
       WHERE hypertable_schema = 'app' AND hypertable_name = 'telemetry_samples'`,
    );
    expect(jobs.rows).toEqual([]);
  });

  // F-45 (ADR-0052): insert-only like the samples, a 1-day hypertable with no jobs.
  it("grants on app.robot_state_changes are exactly the designed ones (insert-only)", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.oid = 'app.robot_state_changes'::regclass AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    expect(result.rows.map((r) => r.grant)).toEqual([
      "humanagi_robot_link_rw:INSERT",
      "humanagi_tenant_rw:SELECT",
    ]);
  });

  it("app.robot_state_changes is a hypertable with 1-day chunks and no jobs", async () => {
    const dims = await superuser.query<{ interval: string }>(
      `SELECT time_interval::text AS interval FROM timescaledb_information.dimensions
       WHERE hypertable_schema = 'app' AND hypertable_name = 'robot_state_changes'`,
    );
    expect(dims.rows).toEqual([{ interval: "1 day" }]);
    const jobs = await superuser.query(
      `SELECT 1 FROM timescaledb_information.jobs
       WHERE hypertable_schema = 'app' AND hypertable_name = 'robot_state_changes'`,
    );
    expect(jobs.rows).toEqual([]);
  });

  // F-46 (ADR-0052 note): robot-link inserts and reads (the copy lookup and
  // RETURNING); a 1-day hypertable with no jobs and its two indexes.
  it("grants on app.robot_events are exactly the designed ones", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.oid = 'app.robot_events'::regclass AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    expect(result.rows.map((r) => r.grant)).toEqual([
      "humanagi_robot_link_rw:INSERT",
      "humanagi_robot_link_rw:SELECT",
      "humanagi_tenant_rw:SELECT",
    ]);
  });

  it("app.robot_events is a hypertable with 1-day chunks, no jobs and its two indexes", async () => {
    const dims = await superuser.query<{ interval: string }>(
      `SELECT time_interval::text AS interval FROM timescaledb_information.dimensions
       WHERE hypertable_schema = 'app' AND hypertable_name = 'robot_events'`,
    );
    expect(dims.rows).toEqual([{ interval: "1 day" }]);
    const jobs = await superuser.query(
      `SELECT 1 FROM timescaledb_information.jobs
       WHERE hypertable_schema = 'app' AND hypertable_name = 'robot_events'`,
    );
    expect(jobs.rows).toEqual([]);
    const indexes = await superuser.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'app' AND tablename = 'robot_events' AND indexname LIKE 'robot_events_robot_%'
       ORDER BY 1`,
    );
    expect(indexes.rows.map((r) => r.indexname)).toEqual([
      "robot_events_robot_event",
      "robot_events_robot_time",
    ]);
  });

  it("robot-link's definer functions are for humanagi_robot_link only", async () => {
    const result = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace AND p.proname LIKE 'robot\\_link\\_%'
       ORDER BY p.proname`,
    );
    expect(result.rows).toEqual([
      {
        proname: "robot_link_certificates",
        prosecdef: true,
        search_path: true,
        // F-12: ingest checks the same certificates (ADR-0037 note).
        grantees: ["humanagi_ingest", "humanagi_robot_link"],
      },
      {
        proname: "robot_link_delivery_files_gc",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_robot_link"],
      },
      {
        proname: "robot_link_due_commands",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_robot_link"],
      },
      {
        proname: "robot_link_due_deliveries",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_robot_link"],
      },
      {
        proname: "robot_link_prune_telemetry",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_robot_link"],
      },
      {
        proname: "robot_link_reset_presence",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_robot_link"],
      },
    ]);
  });

  // F-12 (§5, §6, §8): ingest's definer functions and the trigger functions.
  it("ingest's functions are for humanagi_ingest only, and its trigger functions for no role", async () => {
    const result = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace
         AND p.proname IN ('ingest_sweep_stale', 'ingest_receiving_uploads', 'ingest_abandoned_captures',
                           'mission_runs_abandon_on_retire', 'uploads_immutable')
       ORDER BY p.proname`,
    );
    const ingest = { prosecdef: true, search_path: true, grantees: ["humanagi_ingest"] };
    expect(result.rows).toEqual([
      { proname: "ingest_abandoned_captures", ...ingest },
      { proname: "ingest_receiving_uploads", ...ingest },
      { proname: "ingest_sweep_stale", ...ingest },
      {
        proname: "mission_runs_abandon_on_retire",
        prosecdef: true,
        search_path: true,
        grantees: [],
      },
      { proname: "uploads_immutable", prosecdef: false, search_path: true, grantees: [] },
    ]);
  });

  it("grants on the F-12 tables are exactly the designed ones", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace
         AND c.relname IN ('mission_runs', 'run_manifests', 'captures', 'run_skips',
                           'upload_files', 'upload_chunks', 'upload_refusals', 'analysis_ready')
         AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    const tables = [
      "analysis_ready",
      "captures",
      "mission_runs",
      "run_manifests",
      "run_skips",
      "upload_chunks",
      "upload_files",
      "upload_refusals",
    ];
    const expected = tables.flatMap((t) => [
      ...(t === "upload_chunks" || t === "upload_refusals"
        ? [`${t}:humanagi_ingest_rw:DELETE`]
        : []),
      `${t}:humanagi_ingest_rw:INSERT`,
      `${t}:humanagi_ingest_rw:SELECT`,
      `${t}:humanagi_ingest_rw:UPDATE`,
      // F-18a: robot-link moves dispatched runs; api inserts them.
      ...(t === "mission_runs"
        ? [`${t}:humanagi_robot_link_rw:SELECT`, `${t}:humanagi_robot_link_rw:UPDATE`]
        : []),
      ...(t === "mission_runs" ? [`${t}:humanagi_tenant_rw:INSERT`] : []),
      `${t}:humanagi_tenant_rw:SELECT`,
    ]);
    expect(result.rows.map((r) => r.grant)).toEqual(expected);
  });

  // F-18a (design §6): table grants with row-level security (author decision).
  it("grants on the F-18a tables are exactly the designed ones", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace
         AND c.relname IN ('deliveries', 'delivery_files', 'robot_map_registries')
         AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    expect(result.rows.map((r) => r.grant)).toEqual([
      "deliveries:humanagi_ingest_rw:SELECT",
      "deliveries:humanagi_robot_link_rw:SELECT",
      "deliveries:humanagi_robot_link_rw:UPDATE",
      "deliveries:humanagi_tenant_rw:INSERT",
      "deliveries:humanagi_tenant_rw:SELECT",
      "delivery_files:humanagi_ingest_rw:SELECT",
      "delivery_files:humanagi_robot_link_rw:SELECT",
      "delivery_files:humanagi_tenant_rw:INSERT",
      "delivery_files:humanagi_tenant_rw:SELECT",
      "robot_map_registries:humanagi_robot_link_rw:INSERT",
      "robot_map_registries:humanagi_robot_link_rw:SELECT",
      "robot_map_registries:humanagi_robot_link_rw:UPDATE",
      "robot_map_registries:humanagi_tenant_rw:SELECT",
    ]);
  });

  it("grants on the F-13 tables are exactly the designed ones", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace
         AND c.relname IN ('site_maps', 'maps', 'map_bases', 'map_versions', 'route_nodes', 'route_edges',
                           'map_imports', 'map_grids')
         AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    // api reads every map table, records and cancels imports, and (P5) makes
    // versions current; it never writes bases or grids, and nothing deletes.
    // The worker (P4) reads every map table and writes what an import commit
    // and a grid write; its UPDATE is limited to named columns (below).
    const writes: Record<string, string[]> = {
      map_bases: [],
      map_grids: [],
      map_imports: ["INSERT", "UPDATE"],
      map_versions: ["INSERT"],
      maps: ["INSERT", "UPDATE"],
      route_edges: ["INSERT"],
      route_nodes: ["INSERT"],
      site_maps: ["INSERT", "UPDATE"],
    };
    const workerWrites: Record<string, string[]> = {
      map_bases: ["INSERT"],
      map_grids: ["INSERT"],
      map_imports: [],
      map_versions: ["INSERT"],
      maps: ["INSERT"],
      route_edges: ["INSERT"],
      route_nodes: ["INSERT"],
      site_maps: ["INSERT"],
    };
    const expected = Object.keys(writes)
      .sort()
      .flatMap((t) => [
        ...[...(writes[t] ?? []), "SELECT"].sort().map((priv) => `${t}:humanagi_tenant_rw:${priv}`),
        ...[...(workerWrites[t] ?? []), "SELECT"]
          .sort()
          .map((priv) => `${t}:humanagi_worker_rw:${priv}`),
      ])
      .sort();
    expect(result.rows.map((r) => r.grant).sort()).toEqual(expected);
    // The worker's UPDATE rights are column grants: exactly these columns (design §7).
    const columns = await superuser.query<{ grant: string }>(
      `SELECT c.relname || '.' || att.attname AS grant
       FROM pg_class c JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0
       CROSS JOIN LATERAL aclexplode(att.attacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace AND r.rolname = 'humanagi_worker_rw'
         AND a.privilege_type = 'UPDATE'
       ORDER BY 1`,
    );
    expect(columns.rows.map((r) => r.grant)).toEqual(
      [
        "map_grids.counts",
        "map_grids.failure_reason",
        "map_grids.ground_key",
        "map_grids.height",
        "map_grids.object_key",
        "map_grids.origin_x",
        "map_grids.origin_y",
        "map_grids.params",
        "map_grids.resolution_m",
        "map_grids.state",
        "map_grids.warnings",
        "map_grids.width",
        "map_imports.ended_at",
        "map_imports.failure_detail",
        "map_imports.failure_reason",
        "map_imports.frame_params",
        "map_imports.graph_bytes",
        "map_imports.route_rows",
        "map_imports.state",
        "map_imports.version_id",
        "maps.current_version_id",
        "maps.next_node_id",
        "maps.old_zones_acknowledged_at",
        "maps.replaced_at",
        "maps.replaced_by_map_id",
        "maps.robot_graph_id",
        "maps.robot_graph_name",
        "maps.robot_map_id",
        "maps.robot_map_name",
        "site_maps.current_map_id",
        "site_maps.next_version",
        // F-15a (plan item 1): the publish's commit and fail, and the draft reset.
        "map_drafts.base_version_id",
        "map_drafts.document",
        "map_drafts.holder_id",
        "map_drafts.is_rollback",
        "map_drafts.lease_expires_at",
        "map_drafts.revision",
        "map_drafts.state",
        "map_drafts.updated_at",
        "map_publishes.cleanup_pending",
        "map_publishes.document",
        "map_publishes.ended_at",
        "map_publishes.failure_detail",
        "map_publishes.failure_reason",
        "map_publishes.graph_bytes",
        "map_publishes.rows",
        "map_publishes.state",
      ].sort(),
    );
  });

  it("grants on the F-15a tables are exactly the designed ones", async () => {
    const result = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace
         AND c.relname IN ('map_version_extras', 'map_drafts', 'map_zones', 'map_notes', 'map_publishes',
                           'map_handovers', 'robot_reviews', 'map_pois', 'poi_links')
         AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    // Table-level grants (column UPDATE grants are checked below); nothing deletes.
    const tenant: Record<string, string[]> = {
      map_drafts: ["INSERT", "SELECT"],
      map_handovers: ["INSERT", "SELECT"],
      map_notes: ["SELECT"],
      map_publishes: ["INSERT", "SELECT"],
      // make-current's copy until P4 (plan item 6).
      map_version_extras: ["INSERT", "SELECT"],
      map_zones: ["SELECT"],
      robot_reviews: ["INSERT", "SELECT"],
      // F-15b: read only; the worker writes placements, the sweep links.
      map_pois: ["SELECT"],
      poi_links: ["SELECT"],
    };
    const worker: Record<string, string[]> = {
      map_drafts: ["SELECT"],
      map_notes: ["INSERT", "SELECT"],
      map_publishes: ["SELECT"],
      map_version_extras: ["INSERT", "SELECT"],
      map_zones: ["INSERT", "SELECT"],
      map_pois: ["INSERT", "SELECT"],
    };
    const expected = [
      ...Object.entries(tenant).flatMap(([t, ps]) => ps.map((p) => `${t}:humanagi_tenant_rw:${p}`)),
      ...Object.entries(worker).flatMap(([t, ps]) => ps.map((p) => `${t}:humanagi_worker_rw:${p}`)),
    ].sort();
    expect(result.rows.map((r) => r.grant).sort()).toEqual(expected);
    const columns = await superuser.query<{ grant: string }>(
      `SELECT c.relname || '.' || att.attname AS grant
       FROM pg_class c JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0
       CROSS JOIN LATERAL aclexplode(att.attacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace AND r.rolname = 'humanagi_tenant_rw'
         AND a.privilege_type = 'UPDATE' AND c.relname IN ('map_drafts', 'robot_reviews')
       ORDER BY 1`,
    );
    expect(columns.rows.map((r) => r.grant)).toEqual(
      [
        "map_drafts.base_version_id",
        "map_drafts.document",
        "map_drafts.fencing",
        "map_drafts.holder_id",
        "map_drafts.is_rollback",
        "map_drafts.lease_expires_at",
        "map_drafts.revision",
        "map_drafts.state",
        "map_drafts.updated_at",
        "robot_reviews.graph_bytes",
        "robot_reviews.resolved_at",
        "robot_reviews.resolved_by",
        "robot_reviews.state",
        "robot_reviews.summary",
      ].sort(),
    );
  });

  it("the F-15a functions have a fixed search_path and their designed grants", async () => {
    const result = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace
         AND p.proname IN ('map_editor_checks', 'map_publish_commit', 'map_publish_fail',
                           'map_handover_create', 'map_ids_reserve', 'map_draft_take',
                           'map_publishes_cleaned')`,
    );
    const actual = Object.fromEntries(result.rows.map(({ proname, ...rest }) => [proname, rest]));
    const invoker = (grantees: string[]) => ({ prosecdef: false, search_path: true, grantees });
    expect(actual).toEqual({
      map_draft_take: invoker(["humanagi_tenant_rw"]),
      map_editor_checks: invoker(["humanagi_tenant_rw", "humanagi_worker_rw"]),
      map_handover_create: invoker(["humanagi_tenant_rw"]),
      map_ids_reserve: invoker(["humanagi_tenant_rw"]),
      map_publish_commit: invoker(["humanagi_worker_rw"]),
      map_publish_fail: invoker(["humanagi_worker_rw"]),
      // The sweep's clean-up, as the worker's login, across tenants (definer).
      map_publishes_cleaned: { prosecdef: true, search_path: true, grantees: ["humanagi_worker"] },
    });
  });

  it("the F-16 tables and functions: their designed grants and definers", async () => {
    const grants = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace AND c.relname = 'route_travel_tables'
         AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    expect(grants.rows.map((r) => r.grant)).toEqual([
      "route_travel_tables:humanagi_tenant_rw:SELECT",
      "route_travel_tables:humanagi_worker_rw:SELECT",
    ]);
    // P2: plans are read and inserted by api, superseded through three columns, read by the worker.
    const plans = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace AND c.relname = 'route_plans'
         AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    expect(plans.rows.map((r) => r.grant)).toEqual([
      "route_plans:humanagi_tenant_rw:INSERT",
      "route_plans:humanagi_tenant_rw:SELECT",
      "route_plans:humanagi_worker_rw:SELECT",
    ]);
    const columns = await superuser.query<{ grant: string }>(
      `SELECT r.rolname || ':' || att.attname AS grant
       FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE att.attrelid = 'app.route_plans'::regclass AND att.attnum > 0
         AND a.privilege_type = 'UPDATE'
       ORDER BY 1`,
    );
    expect(columns.rows.map((r) => r.grant)).toEqual([
      "humanagi_tenant_rw:finished_at",
      "humanagi_tenant_rw:reason",
      "humanagi_tenant_rw:state",
    ]);
    const fns = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace
         AND p.proname IN ('route_tables_put', 'route_plan_finish', 'route_plan_sweep')
       ORDER BY p.proname`,
    );
    expect(fns.rows).toEqual([
      // P2: the plan job's result, in the job's tenant.
      {
        proname: "route_plan_finish",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_worker_rw"],
      },
      // P2: the sweep loop, as the worker's login, across tenants.
      {
        proname: "route_plan_sweep",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_worker"],
      },
      {
        proname: "route_tables_put",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_worker_rw"],
      },
    ]);
  });

  it("the F-17a tables and functions: their designed grants, no worker access", async () => {
    const grants = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace
         AND c.relname IN ('routes', 'route_drafts', 'route_versions', 'route_validity')
         AND r.rolname <> 'humanagi_owner'
       ORDER BY 1`,
    );
    // Versions are insert-only; validity is written only through route_validity_put.
    expect(grants.rows.map((r) => r.grant)).toEqual([
      "route_drafts:humanagi_tenant_rw:DELETE",
      "route_drafts:humanagi_tenant_rw:INSERT",
      "route_drafts:humanagi_tenant_rw:SELECT",
      "route_validity:humanagi_tenant_rw:SELECT",
      "route_versions:humanagi_tenant_rw:INSERT",
      "route_versions:humanagi_tenant_rw:SELECT",
      "routes:humanagi_tenant_rw:DELETE",
      "routes:humanagi_tenant_rw:INSERT",
      "routes:humanagi_tenant_rw:SELECT",
    ]);
    const columns = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || r.rolname || ':' || att.attname AS grant
       FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid
       CROSS JOIN LATERAL aclexplode(att.attacl) a JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.relnamespace = 'app'::regnamespace
         AND c.relname IN ('routes', 'route_drafts', 'route_versions', 'route_validity')
         AND att.attnum > 0 AND a.privilege_type = 'UPDATE'
       ORDER BY 1`,
    );
    expect(columns.rows.map((r) => r.grant)).toEqual([
      "route_drafts:humanagi_tenant_rw:document",
      "route_drafts:humanagi_tenant_rw:fencing",
      "route_drafts:humanagi_tenant_rw:holder_id",
      "route_drafts:humanagi_tenant_rw:lease_expires_at",
      "route_drafts:humanagi_tenant_rw:revision",
      "route_drafts:humanagi_tenant_rw:state",
      "route_drafts:humanagi_tenant_rw:updated_at",
      "routes:humanagi_tenant_rw:latest_version",
      "routes:humanagi_tenant_rw:name",
    ]);
    const fns = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace
         AND p.proname IN ('route_draft_take', 'route_validity_put')
       ORDER BY p.proname`,
    );
    expect(fns.rows).toEqual([
      // An invoker, as map_draft_take: it changes only the caller's draft under RLS.
      {
        proname: "route_draft_take",
        prosecdef: false,
        search_path: true,
        grantees: ["humanagi_tenant_rw"],
      },
      // A definer: it inserts the answer and appends the flag as the system.
      {
        proname: "route_validity_put",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_tenant_rw"],
      },
    ]);
  });

  // F-17b (plan item 13): the end leg's lock and via-points on a route version.
  it("app.route_versions has end_locked and end_via, not null with defaults, end_via an array", async () => {
    const cols = await superuser.query<{ attname: string; attnotnull: boolean; def: string }>(
      `SELECT a.attname, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS def
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = 'app.route_versions'::regclass AND a.attname IN ('end_locked', 'end_via')
       ORDER BY a.attname`,
    );
    expect(cols.rows).toEqual([
      { attname: "end_locked", attnotnull: true, def: "false" },
      { attname: "end_via", attnotnull: true, def: "'[]'::jsonb" },
    ]);
    const check = await superuser.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'app.route_versions'::regclass AND conname = 'route_versions_end_via_array'`,
    );
    expect(check.rows[0]?.def).toBe("CHECK ((jsonb_typeof(end_via) = 'array'::text))");
  });

  // F-15d (plan item 26): a published POI's capture settings.
  it("app.map_pois has tasks, not null with an empty-object default, and its two checks", async () => {
    const cols = await superuser.query<{ attnotnull: boolean; def: string }>(
      `SELECT a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS def
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = 'app.map_pois'::regclass AND a.attname = 'tasks'`,
    );
    expect(cols.rows).toEqual([{ attnotnull: true, def: "'{}'::jsonb" }]);
    const checks = await superuser.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'app.map_pois'::regclass
         AND conname IN ('map_pois_tasks_object', 'map_pois_tasks_need_type')
       ORDER BY conname`,
    );
    expect(checks.rows).toEqual([
      {
        conname: "map_pois_tasks_need_type",
        def: "CHECK (((sensor_platform_type_id IS NOT NULL) OR (tasks = '{}'::jsonb)))",
      },
      { conname: "map_pois_tasks_object", def: "CHECK ((jsonb_typeof(tasks) = 'object'::text))" },
    ]);
  });

  it("the F-13 functions are invokers with a fixed search_path and their designed grants", async () => {
    const result = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace
         AND p.proname IN ('map_site_checks', 'map_import_commit', 'map_import_fail', 'maps_append_only',
                           'map_imports_end_cleanup', 'map_imports_sweep', 'map_imports_cleaned',
                           'poi_link_sweep')
       ORDER BY p.proname`,
    );
    expect(result.rows).toEqual([
      // P4: the worker commits and fails imports in the job's tenant.
      {
        proname: "map_import_commit",
        prosecdef: false,
        search_path: true,
        grantees: ["humanagi_worker_rw"],
      },
      {
        proname: "map_import_fail",
        prosecdef: false,
        search_path: true,
        grantees: ["humanagi_worker_rw"],
      },
      // P4: the sweep loop, as the worker's login, across tenants (definers).
      {
        proname: "map_imports_cleaned",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_worker"],
      },
      { proname: "map_imports_end_cleanup", prosecdef: false, search_path: true, grantees: [] },
      {
        proname: "map_imports_sweep",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_worker"],
      },
      {
        proname: "map_site_checks",
        prosecdef: false,
        search_path: true,
        grantees: ["humanagi_tenant_rw", "humanagi_worker_rw"],
      },
      { proname: "maps_append_only", prosecdef: false, search_path: true, grantees: [] },
      // F-15b: the linking sweep, as the worker's login, across tenants (a definer).
      {
        proname: "poi_link_sweep",
        prosecdef: true,
        search_path: true,
        grantees: ["humanagi_worker"],
      },
    ]);
  });

  it("the F-20a job functions are definers with a fixed search_path and their designed grants", async () => {
    const result = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace AND p.proname LIKE 'job\\_%'
       ORDER BY p.proname`,
    );
    const definer = (grantees: string[]) => ({ prosecdef: true, search_path: true, grantees });
    const actual = Object.fromEntries(result.rows.map(({ proname, ...rest }) => [proname, rest]));
    expect(actual).toEqual({
      job_claim: definer(["humanagi_worker"]),
      job_cleanup: definer(["humanagi_worker"]),
      job_complete: definer(["humanagi_worker_rw"]),
      job_enqueue: definer(["humanagi_tenant_rw", "humanagi_worker_rw"]),
      job_extend: definer(["humanagi_worker_rw"]),
      job_fail: definer(["humanagi_worker_rw"]),
      // F-16: the plan sweep's facts (only app.route_plan_sweep calls it), and api's cap counts.
      job_facts: definer([]),
      job_payload: definer(["humanagi_worker_rw"]),
      job_queue_depth: definer(["humanagi_tenant_rw"]),
      job_queue_depth_tenant: definer(["humanagi_tenant_rw"]),
      job_release: definer(["humanagi_worker_rw"]),
      // An immutable helper inside job_fail; no role calls it directly.
      job_retry_delay: { prosecdef: false, search_path: true, grantees: [] },
      job_state: definer(["humanagi_tenant_rw", "humanagi_worker_rw"]),
      job_stats: definer(["humanagi_worker"]),
    });
  });

  it("app.job_slots keeps ADR-0051's four limits (the recorded relaxation of T2)", async () => {
    // 1. No grants to any role but its owner; it has a tenant_id and no row-level security.
    const table = await superuser.query<{ rls: boolean; grantees: string[] }>(
      `SELECT c.relrowsecurity AS rls,
         coalesce((SELECT array_agg(DISTINCT r.rolname::text) FROM aclexplode(c.relacl) a
                   JOIN pg_roles r ON r.oid = a.grantee WHERE r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_class c WHERE c.oid = 'app.job_slots'::regclass`,
    );
    expect(table.rows).toEqual([{ rls: false, grantees: [] }]);
    // 2. Only definer functions owned by humanagi_owner name it (the helper and the jobs FK aside).
    const readers = await superuser.query<{ proname: string; prosecdef: boolean }>(
      `SELECT p.proname, p.prosecdef FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace AND p.prosrc LIKE '%job_slots%'
       ORDER BY p.proname`,
    );
    for (const r of readers.rows)
      expect(r, r.proname).toEqual({ proname: r.proname, prosecdef: true });
    expect(readers.rows.map((r) => r.proname)).toEqual([
      "job_claim",
      "job_cleanup",
      "job_complete",
      "job_enqueue",
      "job_extend",
      "job_facts",
      "job_fail",
      "job_payload",
      "job_queue_depth",
      "job_queue_depth_tenant",
      "job_release",
      "job_state",
      "job_stats",
    ]);
    // 3. The cross-tenant functions return no payload (jsonb data) and no error text.
    const outs = await superuser.query<{ proname: string; args: string }>(
      `SELECT p.proname, pg_get_function_result(p.oid) AS args FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN ('job_claim', 'job_stats', 'job_queue_depth')
       ORDER BY p.proname`,
    );
    for (const o of outs.rows) {
      expect(o.args, o.proname).not.toMatch(/jsonb|data|error/);
    }
    // 4. The other functions check the current tenant.
    const scoped = await superuser.query<{ proname: string; checks: boolean }>(
      `SELECT p.proname, p.prosrc LIKE '%app.current_tenant()%' AS checks FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace
         AND p.proname IN ('job_enqueue', 'job_payload', 'job_extend', 'job_complete', 'job_fail', 'job_release', 'job_state',
                           'job_facts', 'job_queue_depth_tenant')`,
    );
    expect(scoped.rows).toHaveLength(9);
    for (const r of scoped.rows) expect(r.checks, r.proname).toBe(true);
  });

  it("humanagi_provisioner may execute exactly the provisioning functions and has no table privileges", async () => {
    const functions = await superuser.query<{ proname: string }>(
      `SELECT p.proname FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace
         AND has_function_privilege('humanagi_provisioner', p.oid, 'EXECUTE')
       ORDER BY 1`,
    );
    expect(functions.rows.map((r) => r.proname)).toEqual([
      "prov_insert_tenant",
      "prov_invite_check",
      "prov_invite_tenant_admin",
      "prov_open_tenant_chain",
      "prov_platform_audit_append",
      "prov_set_email_domains",
      "prov_set_tenant_active",
      "prov_tenant",
      "prov_tenant_by_org",
      "prov_tenants",
      "upsert_person",
    ]);
    const tables = await superuser.query<{ grant: string }>(
      `SELECT c.relname || ':' || a.privilege_type AS grant
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
       WHERE c.relnamespace = 'app'::regnamespace AND a.grantee = 'humanagi_provisioner'::regrole`,
    );
    expect(tables.rows).toEqual([]);
  });

  it("every F-31 function has its designed security, search_path and grants", async () => {
    const result = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace
         AND p.proname IN ('tenant_people', 'session_delete_for_member', 'tenant_email_domains',
           'tenant_member_subjects', 'platform_grant_for_email', 'repair_tenants',
           'guard_last_tenant_admin', 'tenant_org_id')
       ORDER BY p.proname`,
    );
    const tenant = { prosecdef: true, search_path: true, grantees: ["humanagi_tenant_rw"] };
    const api = { prosecdef: true, search_path: true, grantees: ["humanagi_api"] };
    expect(Object.fromEntries(result.rows.map(({ proname, ...rest }) => [proname, rest]))).toEqual({
      // The trigger function runs as the invoker; triggers need no EXECUTE grant.
      guard_last_tenant_admin: { prosecdef: false, search_path: true, grantees: [] },
      platform_grant_for_email: api,
      repair_tenants: api,
      session_delete_for_member: tenant,
      tenant_email_domains: tenant,
      tenant_member_subjects: tenant,
      tenant_org_id: tenant,
      tenant_people: tenant,
    });
  });

  it("no function other than session_create names step_up_at (no MFA bypass ships)", async () => {
    const result = await superuser.query<{ proname: string }>(
      `SELECT p.proname FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace AND p.prosrc LIKE '%step_up_at%'
       ORDER BY 1`,
    );
    expect(result.rows.map((r) => r.proname)).toEqual(["session_create"]);
  });

  it("the four append-only triggers fire ALWAYS", async () => {
    const result = await superuser.query<{ trigger: string }>(
      `SELECT c.relname || ':' || t.tgname || ':' || t.tgenabled::text AS trigger
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE c.relnamespace = 'app'::regnamespace AND NOT t.tgisinternal
         AND c.relname IN ('audit_events', 'platform_audit_events')
       ORDER BY 1`,
    );
    expect(result.rows.map((r) => r.trigger)).toEqual([
      "audit_events:audit_events_append_only_row:A",
      "audit_events:audit_events_append_only_truncate:A",
      "platform_audit_events:platform_audit_events_append_only_row:A",
      "platform_audit_events:platform_audit_events_append_only_truncate:A",
    ]);
  });

  it("every audit function has its designed security, settings and grants", async () => {
    const result = await superuser.query<{
      proname: string;
      prosecdef: boolean;
      search_path: boolean;
      lock_timeout: boolean;
      grantees: string[];
    }>(
      `SELECT p.proname, p.prosecdef,
         coalesce('search_path=pg_catalog, app, pg_temp' = ANY (p.proconfig), false) AS search_path,
         coalesce('lock_timeout=5s' = ANY (p.proconfig), false) AS lock_timeout,
         coalesce((SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                   FROM aclexplode(p.proacl) a JOIN pg_roles r ON r.oid = a.grantee
                   WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'humanagi_owner'), '{}'::text[]) AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace
         AND (p.proname LIKE 'audit\\_%' OR p.proname LIKE 'platform\\_audit\\_%')
       ORDER BY p.proname`,
    );
    const definer = (grantees: string[], lockTimeout = false) => ({
      prosecdef: true,
      search_path: true,
      lock_timeout: lockTimeout,
      grantees,
    });
    const invoker = { prosecdef: false, search_path: true, lock_timeout: false, grantees: [] };
    const actual = Object.fromEntries(result.rows.map(({ proname, ...rest }) => [proname, rest]));
    expect(actual).toEqual({
      audit_append: definer(
        ["humanagi_robot_link_rw", "humanagi_tenant_rw", "humanagi_worker_rw"],
        true,
      ),
      audit_bytes_v1: invoker,
      audit_chain_status: definer(["humanagi_tenant_rw"]),
      audit_chains: definer(["humanagi_api"]),
      audit_field_v1: invoker,
      audit_hash_v1: invoker,
      audit_head_seq: definer(["humanagi_worker_rw"]),
      audit_init_platform_chain: definer([]),
      audit_open_missing_chains: definer([]),
      audit_open_tenant_chain: definer(["humanagi_platform"], true),
      audit_platform_insert: definer([]),
      audit_record_status: definer(["humanagi_tenant_rw"], true),
      audit_refuse_change: invoker,
      platform_audit_append: definer(["humanagi_platform"], true),
      platform_audit_page: definer(["humanagi_api"]),
      platform_audit_record_status: definer(["humanagi_api"], true),
      platform_audit_rows_at: definer(["humanagi_api"]),
      platform_audit_status: definer(["humanagi_api"]),
    });
  });

  it.each([
    "humanagi_platform",
    "humanagi_provisioner",
    "humanagi_robot_link",
    "humanagi_ingest",
    "humanagi_worker",
  ])("%s has the same statement and idle limits as humanagi_api", async (role) => {
    const result = await superuser.query<{ setting: string }>(
      `SELECT unnest(s.setconfig) AS setting FROM pg_db_role_setting s
         WHERE s.setrole = $1::regrole AND s.setdatabase = 0 ORDER BY 1`,
      [role],
    );
    expect(result.rows.map((r) => r.setting)).toEqual(
      expect.arrayContaining(["idle_in_transaction_session_timeout=60s", "statement_timeout=30s"]),
    );
  });

  it("connects as humanagi_api over TLS 1.3", async () => {
    const db = createDb(dbConfig("humanagi_api"), { max: 1 });
    try {
      await db.ping();
      // The pooled connection stays open after ping; the superuser inspects it.
      const result = await superuser.query<{ ssl: boolean; version: string }>(
        `SELECT s.ssl, s.version FROM pg_stat_ssl s JOIN pg_stat_activity a ON a.pid = s.pid
         WHERE a.usename = 'humanagi_api' AND a.application_name = 'humanagi-api'`,
      );
      expect(result.rows.length).toBeGreaterThan(0);
      for (const row of result.rows) expect(row).toEqual({ ssl: true, version: "TLSv1.3" });
    } finally {
      await db.close();
    }
  });
});
