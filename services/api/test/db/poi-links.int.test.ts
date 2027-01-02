// F-15b (plan items 12 and 18; design TP §7): app.poi_link_sweep against the
// real database, as the worker's login. Route rows come from the real reduced
// fixture of site C (seedMapSite); POIs, robots, runs, captures, handovers and
// times are synthetic. Captures and runs are written as the superuser with
// foreign keys off (session_replication_role = replica), as only ingest
// writes them.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DocPoi } from "@humanagi/shared/maps/editor";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import { resetTenantTables, seedTwoTenants, type Seeded } from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "./support/connections.js";
import { publishSeedVersion, seedMapSite } from "./support/maps.js";

let superuser: pg.Client;
let platform: pg.Client;
let workerLogin: pg.Client;
let db: Db;
let seed: Seeded;
let site: { siteId: string; mapId: string };
let version: { id: string; number: number };
const PUMP = randomUUID();
const VALVE = randomUUID();

const tenant = () => seed.A.tenantId;
const person = () => seed.persons.p1;
const poi = (nodeId: number, name: string, id: string): DocPoi => ({
  id,
  nodeId,
  name,
  sensorPlatformType: null,
  aim: [],
  tasks: {},
});

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  workerLogin = await connect("humanagi_worker");
  db = createDb(dbConfig("humanagi_api"));
});

afterAll(async () => {
  await db.close();
  await workerLogin.end();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
  site = await seedMapSite(superuser, db, tenant(), person());
  // Version 3: POIs on nodes 6 and 9; node 10 renamed to a name node 6 already has.
  const n = await publishSeedVersion(superuser, db, tenant(), person(), site.siteId, (d) => ({
    ...d,
    nodes: d.nodes.map((x) => (x.id === 10 ? { ...x, name: "asset-01" } : x)),
    pois: [poi(6, "Pump P-101", PUMP), poi(9, "Valve V-7", VALVE)],
  }));
  const [v] = await rows<{ id: string; number: number }>(
    "SELECT id, number FROM app.map_versions WHERE site_id = $1 AND number = $2",
    [site.siteId, n],
  );
  if (v === undefined) throw new Error("no version 3");
  version = v;
});

async function rows<R extends object>(sql: string, params: unknown[] = []): Promise<R[]> {
  return (await superuser.query<R>(sql, params)).rows;
}

/** A verified capture of tenant A's robot at `siteId`, taken at now() + `offset`. */
async function capture(
  poiRef: string | null,
  o: { siteId?: string; offset?: string; robotId?: string; listed?: boolean } = {},
): Promise<string> {
  const id = randomUUID();
  const run = randomUUID();
  await superuser.query("BEGIN");
  try {
    await superuser.query("SET LOCAL session_replication_role = replica");
    await superuser.query(
      `INSERT INTO app.mission_runs (id, tenant_id, site_id, robot_id, robot_run_id, assignment_id)
       VALUES ($1, $2, $3, $4, gen_random_uuid(), gen_random_uuid())`,
      [run, tenant(), o.siteId ?? site.siteId, o.robotId ?? seed.A.robotId],
    );
    await superuser.query(
      `INSERT INTO app.captures (id, tenant_id, run_id, robot_id, file_id, poi_ref, slot, output, assignment_id,
         descriptor_id, descriptor_version, data_kind, content_type, captured_at, size, sha256, state, verified_at,
         object_key, manifest_id, correlation_id)
       VALUES ($1, $2, $3, $4, 'img-1', $5, 'thermal', 'radiometric_frame', gen_random_uuid(), 'optris.pi-thermal',
         '1.0', 'thermal_image', 'application/octet-stream', now() + $6::interval, 1, '\\x${"00".repeat(32)}',
         $7, CASE WHEN $7 = 'verified' THEN clock_timestamp() END, 'k', gen_random_uuid(), 'c')`,
      [
        id,
        tenant(),
        run,
        o.robotId ?? seed.A.robotId,
        poiRef,
        o.offset ?? "1 hour",
        o.listed === true ? "listed" : "verified",
      ],
    );
    await superuser.query("COMMIT");
  } catch (err) {
    await superuser.query("ROLLBACK");
    throw err;
  }
  return id;
}

/** A handover of `versionId` to the robot at `siteId`, made at now() + `offset`. */
async function handover(versionId: string, offset: string, siteId = site.siteId): Promise<void> {
  await superuser.query("BEGIN");
  try {
    await superuser.query("SET LOCAL session_replication_role = replica");
    await superuser.query(
      `INSERT INTO app.map_handovers (tenant_id, site_id, map_id, version_id, robot_id, kind, window_start,
         window_end, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, 'export', 2000000, 2001000, $6, now() + $7::interval)`,
      [tenant(), siteId, site.mapId, versionId, seed.A.robotId, person(), offset],
    );
    await superuser.query("COMMIT");
  } catch (err) {
    await superuser.query("ROLLBACK");
    throw err;
  }
}

async function sweep(limit = 1000): Promise<Record<string, unknown>> {
  const r = await workerLogin.query<{ s: Record<string, unknown> }>(
    "SELECT app.poi_link_sweep($1) AS s",
    [limit],
  );
  return r.rows[0]?.s ?? {};
}

async function linkOf(captureId: string) {
  const [row] = await rows<{
    poi_id: string | null;
    version_id: string | null;
    method: string;
    reason: string | null;
    reason_detail: Record<string, unknown>;
  }>(
    "SELECT poi_id, version_id, method, reason, reason_detail FROM app.poi_links WHERE capture_id = $1",
    [captureId],
  );
  return row;
}

describe("app.poi_link_sweep (TP §7)", () => {
  it("links a platform POI id, and refuses one unknown at the site", async () => {
    const known = await capture(`poi:${PUMP}`);
    const unknown = await capture(`poi:${randomUUID()}`);
    await sweep();
    expect(await linkOf(known)).toMatchObject({ poi_id: PUMP, method: "poi_id", reason: null });
    expect(await linkOf(unknown)).toMatchObject({
      poi_id: null,
      version_id: null,
      method: "poi_id",
      reason: "poi_unknown",
    });
  });

  it("uses the version given to the robot before the capture, else the one current then", async () => {
    const [v2] = await rows<{ id: string }>(
      "SELECT id FROM app.map_versions WHERE site_id = $1 AND number = 2",
      [site.siteId],
    );
    // Given version 2 (no POIs) an hour ago: node 6 has no POI there.
    await handover(v2?.id ?? "", "-1 hour");
    const given = await capture("node:6");
    // A handover after the capture is ignored; so is one at another site.
    await handover(version.id, "+2 hours");
    await handover(version.id, "-30 minutes", seed.A.siteIds[0]);
    await sweep();
    expect(await linkOf(given)).toMatchObject({
      method: "node_given",
      reason: "no_poi_at_node",
      reason_detail: { n: 6, v: 2 },
      version_id: v2?.id,
    });
  });

  it("without a handover, links by the site's version current at the capture's time", async () => {
    const c = await capture("node:6");
    await sweep();
    expect(await linkOf(c)).toMatchObject({
      poi_id: PUMP,
      version_id: version.id,
      method: "node_current_then",
    });
  });

  it("checks a graph id against the Map's robot graph id", async () => {
    const missing = await capture("node:G:6");
    await superuser.query("UPDATE app.maps SET robot_graph_id = $2 WHERE id = $1", [
      site.mapId,
      "0b000000-0000-4000-8000-000000000001",
    ]);
    const right = await capture("node:0B000000-0000-4000-8000-000000000001:6");
    const wrong = await capture("node:a:b:3");
    await sweep();
    expect(await linkOf(missing)).toMatchObject({ reason: "graph_mismatch" });
    expect(await linkOf(right)).toMatchObject({ poi_id: PUMP, reason: null });
    expect(await linkOf(wrong)).toMatchObject({ reason: "graph_mismatch" });
  });

  it("matches a label to a node name unique in the version, and says why otherwise", async () => {
    const unique = await capture("ASSET-02");
    const twice = await capture("asset-01");
    const none = await capture("pyro278");
    const bare = await capture("asset-04");
    await sweep();
    expect(await linkOf(unique)).toMatchObject({ poi_id: VALVE, method: "node_current_then" });
    expect(await linkOf(twice)).toMatchObject({
      reason: "name_repeated",
      reason_detail: { label: "asset-01", v: version.number },
    });
    expect(await linkOf(none)).toMatchObject({ reason: "no_node_named" });
    expect(await linkOf(bare)).toMatchObject({ reason: "no_poi_at_node" });
  });

  // F-18b §3: the sweep's SQL parser and the shared TypeScript parser read the same grammar;
  // each example of the shared table parses here as it does there.
  it("parses every example of the shared reference table as the TypeScript parser does", async () => {
    const table = JSON.parse(
      readFileSync(
        new URL(
          "../../../../packages/shared/src/manifest/fixtures/synthetic/poi-refs.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as {
      examples: { ref: string | null; parsed: { kind: "poi" | "node" | "label" | "none" } }[];
    };
    const ids: [string, string][] = [];
    for (const e of table.examples) ids.push([await capture(e.ref), e.parsed.kind]);
    await sweep();
    for (const [id, kind] of ids) {
      const link = await linkOf(id);
      const seen =
        link?.method === "poi_id"
          ? "poi"
          : link?.reason === "no_poi_ref"
            ? "none"
            : link?.reason === "no_node_named"
              ? "label"
              : "node";
      expect({ id, seen }).toEqual({ id, seen: kind });
    }
  });

  it("treats malformed refs as labels, and the other captures of the tick still link", async () => {
    const badPoi = await capture("poi:abc");
    const bigNode = await capture("node:99999999999");
    const good = await capture(`poi:${PUMP}`);
    await sweep();
    expect(await linkOf(badPoi)).toMatchObject({ reason: "no_node_named" });
    expect(await linkOf(bigNode)).toMatchObject({ reason: "no_node_named" });
    expect(await linkOf(good)).toMatchObject({ poi_id: PUMP });
  });

  it("records no place, and no version at a site without a map", async () => {
    const empty = await capture(null);
    const mapless = await capture("node:6", { siteId: seed.A.siteIds[0] });
    await sweep();
    expect(await linkOf(empty)).toMatchObject({
      method: "none",
      reason: "no_poi_ref",
      version_id: null,
    });
    expect(await linkOf(mapless)).toMatchObject({
      method: "none",
      reason: "no_version",
      version_id: null,
    });
  });

  it("links each capture once, at most the limit per tenant per call, verified captures only", async () => {
    await capture("node:6");
    await capture("node:9");
    await capture("node:6", { listed: true });
    const first = await sweep(1);
    expect(first).toMatchObject({ linked: { node_current_then: 1 } });
    await sweep(1);
    const again = await sweep(5);
    expect(again).toEqual({ linked: {}, unmatched: {} });
    expect(await rows("SELECT count(*)::int AS n FROM app.poi_links")).toEqual([{ n: 2 }]);
  });

  it("links nothing for a label naming another tenant's node", async () => {
    const other = await seedMapSite(superuser, db, seed.B.tenantId, seed.persons.p1);
    await publishSeedVersion(
      superuser,
      db,
      seed.B.tenantId,
      seed.persons.p1,
      other.siteId,
      (d) => ({
        ...d,
        nodes: d.nodes.map((x) => (x.id === 10 ? { ...x, name: "only-in-b" } : x)),
        pois: [poi(10, "B's asset", randomUUID())],
      }),
    );
    const c = await capture("only-in-b");
    await sweep();
    expect(await linkOf(c)).toMatchObject({ poi_id: null, reason: "no_node_named" });
  });

  it("links 10,000 captures of one tenant within 10 seconds", async () => {
    await superuser.query("BEGIN");
    await superuser.query("SET LOCAL session_replication_role = replica");
    const run = randomUUID();
    await superuser.query(
      `INSERT INTO app.mission_runs (id, tenant_id, site_id, robot_id, robot_run_id, assignment_id)
       VALUES ($1, $2, $3, $4, gen_random_uuid(), gen_random_uuid())`,
      [run, tenant(), site.siteId, seed.A.robotId],
    );
    await superuser.query(
      `INSERT INTO app.captures (tenant_id, run_id, robot_id, file_id, poi_ref, slot, output, assignment_id,
         descriptor_id, descriptor_version, data_kind, content_type, captured_at, size, sha256, state, verified_at,
         object_key, manifest_id, correlation_id)
       SELECT $1, $2, $3, 'f-' || i, CASE WHEN i % 2 = 0 THEN 'node:6' ELSE 'asset-02' END, 'thermal', 'x',
         gen_random_uuid(), 'optris.pi-thermal', '1.0', 'thermal_image', 'application/octet-stream',
         now() + interval '1 hour', 1, '\\x${"00".repeat(32)}', 'verified', now(), 'k', gen_random_uuid(), 'c'
       FROM generate_series(1, 10000) AS i`,
      [tenant(), run, seed.A.robotId],
    );
    await superuser.query("COMMIT");
    const started = Date.now();
    const result = await sweep(10000);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result).toMatchObject({ linked: { node_current_then: 10000 } });
  }, 60_000);
});
