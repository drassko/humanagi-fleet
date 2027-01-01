// Cross-tenant isolation (F-03, CUJ 3): under tenant A's context, no select,
// insert, update or delete reaches tenant B's rows, for every tenant table.
// The table list comes from the catalog, so a new tenant table is covered
// without editing this file (it fails until it has a row builder).
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db, type Query, type TxOptions } from "../../src/db/index.js";
import { positionPoints, positionRobots } from "../../src/db/live-map.js";
import {
  newRequestId,
  resetTenantTables,
  rowBuilders,
  SEED,
  seedCommands,
  seedPresence,
  seedMaps,
  seedEvents,
  seedStateChanges,
  seedTelemetry,
  seedUploads,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState, tenantTables } from "./support/connections.js";
import { seedSensorKits } from "./support/sensors.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let seed: Seeded;

// The tenant tables, read from the catalog before the tests are defined.
const catalog = await connect("postgres");
const tables = await tenantTables(catalog);
await catalog.end();

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"));
});

afterAll(async () => {
  await db.close();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
  await seedPresence(superuser, seed);
  await seedCommands(superuser, seed);
  await seedTelemetry(superuser, seed);
  await seedStateChanges(superuser, seed);
  await seedEvents(superuser, seed);
  const kits = await seedSensorKits(platform, superuser, db, seed);
  await seedUploads(superuser, seed, kits);
  await seedMaps(superuser, seed);
});

/**
 * The column that identifies a row within a tenant: `id`, except for tables
 * keyed by robot (F-08: one presence row per robot; telemetry by robot and time).
 */
const KEY: Record<string, string> = {
  robot_presence: "robot_id",
  telemetry_samples: "robot_id",
  // F-45: state changes, keyed by robot and time.
  robot_state_changes: "robot_id",
  robot_events: "robot_id",
  // F-12: tables keyed by another row's ID, or (refusals) by robot.
  upload_chunks: "upload_file_id",
  analysis_ready: "capture_id",
  upload_refusals: "robot_id",
  // F-13: one row per site; route rows keyed by their version.
  site_maps: "site_id",
  route_nodes: "version_id",
  route_edges: "version_id",
  // F-14a: a current period, keyed by its version.
  site_map_periods: "version_id",
  // F-15a: keyed by their version, Map, zone or note.
  map_version_extras: "version_id",
  map_drafts: "map_id",
  map_zones: "zone_id",
  map_notes: "note_id",
  // F-15b: keyed by POI and capture.
  map_pois: "poi_id",
  poi_links: "capture_id",
  // F-16: one row per version.
  route_travel_tables: "version_id",
  // F-17a: one draft per route; validity keyed by its route version.
  route_drafts: "route_id",
  route_validity: "route_version_id",
  // F-18a: file bytes keyed by their hash; one registry per robot.
  delivery_files: "encode(sha256, 'hex')",
  robot_map_registries: "robot_id",
};
const keyOf = (table: string): string => KEY[table] ?? "id";

/** One row key of `table` that belongs to `tenantId`, read as the superuser. */
async function rowOf(table: string, tenantId: string): Promise<string> {
  const result = await superuser.query<{ id: string }>(
    `SELECT ${keyOf(table)} AS id FROM app.${table} WHERE tenant_id = $1 LIMIT 1`,
    [tenantId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`No ${table} row for tenant ${tenantId}`);
  return row.id;
}

/** F-12's upload tables (design §5), written only by ingest. */
const UPLOAD_TABLES = [
  "mission_runs",
  "run_manifests",
  "captures",
  "run_skips",
  "upload_files",
  "upload_chunks",
  "upload_refusals",
  "analysis_ready",
];

/** F-13's map tables (design §4). */
const MAP_TABLES = [
  "site_maps",
  "maps",
  "map_bases",
  "map_versions",
  "route_nodes",
  "route_edges",
  "map_imports",
  "map_grids",
  // F-14a: the current periods (append-only).
  "site_map_periods",
  // F-15a (plan item 9): no role deletes from the editor's tables.
  "map_version_extras",
  "map_drafts",
  "map_zones",
  "map_notes",
  "map_publishes",
  "map_handovers",
  "robot_reviews",
  // F-15b: append-only placements, insert-only links.
  "map_pois",
  "poi_links",
  // F-16: travel tables, written only through app.route_tables_put; plans, deleted only by
  // the sweep (a definer).
  "route_travel_tables",
  "route_plans",
  // F-17a: versions are insert-only; validity is written only through app.route_validity_put.
  "route_versions",
  "route_validity",
];

/**
 * Tenant tables that grant no DELETE (F-07: robots, their certificates and
 * tokens are history). A DELETE on them is refused outright (42501) instead of
 * matching no rows.
 */
const NO_DELETE = new Set([
  "robots",
  "robot_certificates",
  "robot_enrollment_tokens",
  "robot_presence",
  "commands",
  "telemetry_samples",
  // F-45: robot-link inserts state changes; nothing deletes them.
  "robot_state_changes",
  // F-46: robot-link inserts events; nothing deletes them.
  "robot_events",
  // F-11: assignments and attachments are history; tenants only read them.
  "sensor_platform_assignments",
  "sensor_attachments",
  // F-12: ingest writes the upload tables; api only reads them.
  ...UPLOAD_TABLES,
  // F-18a: deliveries are history; file bytes go only by robot-link's cleanup
  // (a definer); registries are robot-link's.
  "deliveries",
  "delivery_files",
  "robot_map_registries",
  // F-13: maps are history; nothing deletes them.
  ...MAP_TABLES,
]);

/**
 * Tenant tables api's tenant role may read but not update (F-08: robot-link
 * writes presence and moves command states). An UPDATE on them is refused
 * outright (42501).
 */
const NO_UPDATE = new Set([
  "robot_presence",
  "commands",
  "telemetry_samples",
  // F-45: robot-link inserts them.
  "robot_state_changes",
  // F-46: robot-link inserts them.
  "robot_events",
  // F-11: the platform and tenant definer functions write them.
  "sensor_platform_assignments",
  "sensor_attachments",
  // F-12: ingest writes them.
  ...UPLOAD_TABLES,
  // F-18a: robot-link moves deliveries and writes registries; file bytes never change.
  "deliveries",
  "delivery_files",
  "robot_map_registries",
  // F-13: append-only, or written by the worker.
  "map_bases",
  "map_versions",
  "route_nodes",
  "route_edges",
  "map_grids",
  // F-14a: append-only.
  "site_map_periods",
  // F-15a: append-only (extras, zones, notes, handovers), written by the worker
  // (publishes), or updated only in named columns (drafts, reviews).
  "map_version_extras",
  "map_zones",
  "map_notes",
  "map_handovers",
  "map_publishes",
  "map_drafts",
  "robot_reviews",
  // F-15b: append-only placements (written by the worker), insert-only links (the sweep).
  "map_pois",
  "poi_links",
  // F-16: written only through app.route_tables_put (the worker); plans have only a
  // column-level UPDATE grant (superseding).
  "route_travel_tables",
  "route_plans",
  // F-17a: routes and drafts are updated only in named columns; versions and validity never.
  "routes",
  "route_drafts",
  "route_versions",
  "route_validity",
]);

function underA<T>(fn: (q: Query) => Promise<T>, options?: TxOptions): Promise<T> {
  return db.tx(
    { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
    fn,
    options,
  );
}

describe("tenant tables", () => {
  it("are found in the catalog", () => {
    expect(tables).toEqual(expect.arrayContaining(["memberships", "role_grants", "sites"]));
  });

  it("each have a row builder", () => {
    for (const table of tables) {
      expect(rowBuilders[table], `add a builder for ${table}`).toBeDefined();
    }
  });
});

describe.each(tables)("under tenant A's context: %s", (table) => {
  it("selecting B's row by ID returns nothing", async () => {
    const idB = await rowOf(table, seed.B.tenantId);
    const rows = await underA((q) =>
      q.query(`SELECT ${keyOf(table)} FROM app.${table} WHERE ${keyOf(table)} = $1`, [idB]),
    );
    expect(rows).toEqual([]);
  });

  it("a bulk select returns only A's rows", async () => {
    const rows = await underA((q) =>
      q.query<{ tenant_id: string }>(`SELECT tenant_id FROM app.${table}`),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.tenant_id))).toEqual(new Set([seed.A.tenantId]));
  });

  it("inserting a row with B's tenant_id is refused", async () => {
    const builder = rowBuilders[table];
    if (!builder) throw new Error(`add a builder for ${table}`);
    const { sql, params } = builder(seed, seed.B.tenantId);
    await expectSqlState(
      underA((q) => q.query(sql, params), SEED),
      "42501",
    );
  });

  it("updating or deleting B's row affects no rows", async () => {
    const idB = await rowOf(table, seed.B.tenantId);
    const key = keyOf(table);
    if (NO_UPDATE.has(table)) {
      await expectSqlState(
        underA((q) =>
          q.query(`UPDATE app.${table} SET tenant_id = tenant_id WHERE ${key} = $1`, [idB]),
        ),
        "42501",
      );
    } else {
      const updated = await underA((q) =>
        q.query(
          `UPDATE app.${table} SET tenant_id = tenant_id WHERE ${key} = $1 RETURNING ${key}`,
          [idB],
        ),
      );
      expect(updated).toEqual([]);
    }
    if (NO_DELETE.has(table)) {
      await expectSqlState(
        underA((q) => q.query(`DELETE FROM app.${table} WHERE ${key} = $1`, [idB])),
        "42501",
      );
    } else {
      const deleted = await underA((q) =>
        q.query(`DELETE FROM app.${table} WHERE ${key} = $1 RETURNING ${key}`, [idB]),
      );
      expect(deleted).toEqual([]);
    }
    expect(await rowOf(table, seed.B.tenantId)).toBe(idB);
  });

  it("moving A's row to B is refused", async () => {
    const idA = await rowOf(table, seed.A.tenantId);
    await expectSqlState(
      underA((q) =>
        q.query(`UPDATE app.${table} SET tenant_id = $1 WHERE ${keyOf(table)} = $2`, [
          seed.B.tenantId,
          idA,
        ]),
      ),
      "42501",
    );
  });
});

describe("constraints under tenant A's context", () => {
  it("a grant for a person without a membership in A fails the foreign key", async () => {
    await expectSqlState(
      underA((q) =>
        q.query(
          "INSERT INTO app.role_grants (tenant_id, person_id, role) VALUES ($1, $2, 'viewer')",
          [seed.A.tenantId, seed.persons.spare],
        ),
      ),
      "23503",
    );
  });

  it("a grant pointing at B's site fails the foreign key", async () => {
    await expectSqlState(
      underA((q) =>
        q.query(
          "INSERT INTO app.role_grants (tenant_id, person_id, role, site_id) VALUES ($1, $2, 'viewer', $3)",
          [seed.A.tenantId, seed.persons.p1, seed.B.siteIds[0]],
        ),
      ),
      "23503",
    );
  });

  it("a site-scoped tenant_admin grant fails the check", async () => {
    await expectSqlState(
      underA((q) =>
        q.query(
          "INSERT INTO app.role_grants (tenant_id, person_id, role, site_id) VALUES ($1, $2, 'tenant_admin', $3)",
          [seed.A.tenantId, seed.persons.p2, seed.A.siteIds[0]],
        ),
      ),
      "23514",
    );
  });

  it("the same grant cannot be stored twice", async () => {
    await expectSqlState(
      underA((q) =>
        q.query(
          "INSERT INTO app.role_grants (tenant_id, person_id, role) VALUES ($1, $2, 'tenant_admin')",
          [seed.A.tenantId, seed.persons.p1],
        ),
      ),
      "23505",
    );
  });

  it("deleting a membership removes that person's grants in A only", async () => {
    await underA(
      (q) =>
        q.query("DELETE FROM app.memberships WHERE tenant_id = $1 AND person_id = $2", [
          seed.A.tenantId,
          seed.persons.p2,
        ]),
      SEED,
    );
    const grants = await superuser.query<{ tenant_id: string }>(
      "SELECT tenant_id FROM app.role_grants WHERE person_id = $1",
      [seed.persons.p2],
    );
    expect(grants.rows.map((r) => r.tenant_id)).toEqual([seed.B.tenantId]);
  });
});

// The tenant audit tables (F-05): append-only, written only through
// app.audit_append, identified by (tenant_id, seq); the head table is unreadable.
// F-14a plan item 31: the positions read's queries, on seeds whose samples
// carry their site. B's robots and B's site return nothing under A.
describe("the positions read under tenant A's context", () => {
  const hour = () => {
    const to = new Date(Date.now() + 60_000);
    return [new Date(to.getTime() - 2 * 3_600_000), to] as const;
  };

  it("returns A's robot and its samples at A's site", async () => {
    const [from, to] = hour();
    const out = await underA(async (q) => ({
      robots: await positionRobots(q, seed.A.siteIds[0], [seed.A.robotId]),
      points: await positionPoints(q, seed.A.siteIds[0], [seed.A.robotId], from, to),
    }));
    expect(out.robots.map((r) => r.robot_id)).toEqual([seed.A.robotId]);
    expect(out.robots[0]?.at).not.toBeNull();
    expect(out.points).toHaveLength(1);
  });

  it("returns nothing for B's robot, at B's site or at A's", async () => {
    const [from, to] = hour();
    for (const site of [seed.B.siteIds[0], seed.A.siteIds[0]]) {
      const out = await underA(async (q) => ({
        robots: await positionRobots(q, site, [seed.B.robotId]),
        points: await positionPoints(q, site, [seed.B.robotId], from, to),
      }));
      expect(out).toEqual({ robots: [], points: [] });
    }
  });
});

describe("audit tables under tenant A's context", () => {
  const appendUnderA = () =>
    underA(
      (q) =>
        q.query<{ seq: string }>(
          "SELECT out_seq::text AS seq FROM app.audit_append('audit.chain.opened', 'done', NULL, 'tenant', NULL, NULL, '{}')",
        ),
      SEED,
    );

  it("are not in the generic loop", () => {
    expect(tables).not.toContain("audit_events");
    expect(tables).not.toContain("audit_heads");
  });

  it("a bulk select of audit_events returns only A's rows", async () => {
    await appendUnderA();
    const rows = await underA((q) =>
      q.query<{ tenant_id: string }>("SELECT tenant_id FROM app.audit_events"),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.tenant_id))).toEqual(new Set([seed.A.tenantId]));
  });

  it("refuses a direct INSERT, UPDATE and DELETE on audit_events", async () => {
    await expectSqlState(
      underA(
        (q) =>
          q.query("INSERT INTO app.audit_events (tenant_id, seq) VALUES ($1, 99)", [
            seed.A.tenantId,
          ]),
        SEED,
      ),
      "42501",
    );
    await expectSqlState(
      underA((q) => q.query("UPDATE app.audit_events SET reason = 'x'"), SEED),
      "42501",
    );
    await expectSqlState(
      underA((q) => q.query("DELETE FROM app.audit_events"), SEED),
      "42501",
    );
  });

  it("cannot read audit_heads", async () => {
    await expectSqlState(
      underA((q) => q.query("SELECT * FROM app.audit_heads")),
      "42501",
    );
  });

  it("an append under A never changes B's chain", async () => {
    const before = await superuser.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM app.audit_events WHERE tenant_id = $1",
      [seed.B.tenantId],
    );
    await appendUnderA();
    const after = await superuser.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM app.audit_events WHERE tenant_id = $1",
      [seed.B.tenantId],
    );
    expect(after.rows).toEqual(before.rows);
  });
});
