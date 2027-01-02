// Synthetic test data (CLAUDE.md §5.2): tenants, robots, runs, manifests, references and
// checksums; the descriptors are the launch ones and the map is the reduced fixture C.
/**
 * F-18b against the real database (design §2, §5): a dispatched run's progress read from
 * its manifests' captures and skips through the run's own stops, its tenant scope, and a
 * recorded (not asserted) timing for a large run.
 */
import { createHash, randomUUID } from "node:crypto";
import { acceptManifest, createCoreDb, openUpload, type CoreDb, type Scope } from "@humanagi/db";
import type { LiveBus } from "@humanagi/shared/live";
import type { RunManifest } from "@humanagi/shared/manifest";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import { getRunProgress } from "../../src/db/run-progress.js";
import { resetTenantTables, seedTwoTenants, type Seeded } from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "./support/connections.js";
import { seedMapSite } from "./support/maps.js";
import { assignKit, attachKit, ensureLaunchCatalogue, seedVisualKit } from "./support/sensors.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let ingest: CoreDb;
let seed: Seeded;
let assignmentA: string;

const live: LiveBus = {
  publish: () => Promise.resolve(),
  subscribe: () => () => undefined,
  close: () => Promise.resolve(),
};

const sha = (b: Buffer | string): Buffer => createHash("sha256").update(b).digest();

function scope(): Scope {
  return {
    tenantId: seed.A.tenantId,
    robotId: seed.A.robotId,
    siteId: seed.A.siteIds[0],
    correlationId: `test-${randomUUID()}`,
  };
}

type Entry = RunManifest["entries"][number];
const file = (id: string, poi: string | null): Entry => ({
  kind: "file",
  file_id: id,
  slot: "visual",
  output: "image",
  poi,
  task: null,
  captured_at: "2027-01-02T12:00:00.000Z",
  pose: null,
  size: 10,
  sha256: sha(id).toString("hex"),
  metadata: {},
});
const skipped = (id: string, poi: string, reason: string): Entry => ({
  kind: "skipped",
  skip_id: id,
  poi,
  task: null,
  slot: "visual",
  reason,
});

/** Accepts one manifest for `runId`, as ingest does after read-back. */
async function sendManifest(runId: string, entries: Entry[], final = false) {
  const s = scope();
  const streamId = randomUUID();
  const fileId = `manifest.${randomUUID().slice(0, 8)}`;
  const opened = await openUpload(ingest, s, {
    robotRunId: runId,
    fileId,
    kind: "manifest",
    streamId,
  });
  if ("refused" in opened) throw new Error(opened.refused);
  const manifest: RunManifest = {
    schema: "humanagi.run-manifest.v1",
    run_id: runId,
    final,
    entries,
  };
  return acceptManifest(ingest, live, s, {
    uploadId: opened.uploadId,
    streamId,
    siteId: s.siteId,
    manifest,
    sha256: sha(JSON.stringify(manifest)),
    size: 100,
    fileId,
    writeObject: () => Promise.resolve(),
  });
}

interface DispatchedRun {
  runId: string;
  poiIds: string[];
  nodes: number[];
  graphId: string | null;
}

/**
 * A dispatched run of robot A on a route version whose stops are `count` POIs: the
 * first two on real route nodes of the seeded map, with names; the rest synthetic.
 */
async function dispatchedRun(count = 2): Promise<DispatchedRun> {
  const { siteId: mapSite } = await seedMapSite(superuser, db, seed.A.tenantId, seed.persons.p1);
  const mv = (
    await superuser.query<{ id: string; map_id: string }>(
      `SELECT id, map_id FROM app.map_versions WHERE tenant_id = $1 AND site_id = $2
       ORDER BY number LIMIT 1`,
      [seed.A.tenantId, mapSite],
    )
  ).rows[0];
  if (mv === undefined) throw new Error("no map version");
  const graphId = randomUUID();
  await superuser.query("UPDATE app.maps SET robot_graph_id = $1 WHERE id = $2", [
    graphId,
    mv.map_id,
  ]);
  const real = (
    await superuser.query<{ node_id: number }>(
      "SELECT node_id FROM app.route_nodes WHERE version_id = $1 ORDER BY node_id LIMIT 2",
      [mv.id],
    )
  ).rows.map((r) => r.node_id);
  const nodes = Array.from({ length: count }, (_, i) => real[i] ?? 100_000 + i);
  const poiIds = nodes.map(() => randomUUID());
  for (const [i, node] of real.entries()) {
    await superuser.query(
      `INSERT INTO app.map_pois (tenant_id, version_id, poi_id, site_id, node_id, name)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [seed.A.tenantId, mv.id, poiIds[i], mapSite, node, `Asset ${i + 1} (synthetic)`],
    );
  }
  const routeId = randomUUID();
  const routeVersionId = randomUUID();
  await superuser.query(
    `INSERT INTO app.routes (id, tenant_id, site_id, name, latest_version, created_by)
     VALUES ($1, $2, $3, 'Progress round (synthetic)', 1, $4)`,
    [routeId, seed.A.tenantId, mapSite, seed.persons.p1],
  );
  await superuser.query(
    `INSERT INTO app.route_versions (id, tenant_id, route_id, number, map_version_id,
       engine_version, robot_model, start_node, end_node, stops, legs, length_m, time_s, published_by)
     VALUES ($1, $2, $3, 1, $4, 1, 'A2-W', 0, 0, $5, '[]', 0, 0, $6)`,
    [
      routeVersionId,
      seed.A.tenantId,
      routeId,
      mv.id,
      JSON.stringify(poiIds.map((poiId, i) => ({ poiId, nodeId: nodes[i] }))),
      seed.persons.p1,
    ],
  );
  const runId = randomUUID();
  await superuser.query(
    `INSERT INTO app.mission_runs (id, tenant_id, site_id, robot_id, robot_run_id, origin,
       assignment_id, mission_status, route_version_id, map_version_id, mission_sha256, sent,
       dispatched_by, agent_kind)
     VALUES ($1, $2, $3, $4, $1, 'dispatch', $5, 'running', $6, $7, $8, '{}', $9, 'simulator')`,
    [
      runId,
      seed.A.tenantId,
      seed.A.siteIds[0],
      seed.A.robotId,
      assignmentA,
      routeVersionId,
      mv.id,
      sha("mission"),
      seed.persons.p1,
    ],
  );
  return { runId, poiIds, nodes, graphId };
}

const read = (tenantId: string, runId: string, siteId = seed.A.siteIds[0]) =>
  db.tx({ tenantId, requestId: `test-${randomUUID()}`, actor: { kind: "system" } }, (q) =>
    getRunProgress(q, siteId, runId),
  );

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"));
  ingest = createCoreDb(dbConfig("humanagi_ingest"), {
    tenantRole: "humanagi_ingest_rw",
    applicationName: "humanagi-ingest-progress-test",
    max: 2,
  });
});

afterAll(async () => {
  await ingest.close();
  await db.close();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
  await ensureLaunchCatalogue(superuser);
  assignmentA = await assignKit(platform, await seedVisualKit(superuser), seed.A.tenantId);
  await attachKit(
    db,
    {
      tenantId: seed.A.tenantId,
      siteId: seed.A.siteIds[0],
      robotId: seed.A.robotId,
      personId: seed.persons.p1,
    },
    assignmentA,
  );
});

describe("getRunProgress (F-18b §2, §5)", () => {
  it("folds the run's captures and skips into one row per stop, through the run's own stops", async () => {
    const run = await dispatchedRun();
    expect(
      await sendManifest(run.runId, [
        file("img-0001", `node:${run.graphId?.toUpperCase()}:${run.nodes[0]}`),
        file("img-0002", "Pump P-101"),
        skipped("skip-0001", `poi:${run.poiIds[1]}`, "path blocked"),
      ]),
    ).toMatchObject({ outcome: "appended" });
    const p = await read(seed.A.tenantId, run.runId);
    expect(p.total).toBe(2);
    expect(p.rows.map((r) => [r.poiName, r.state])).toEqual([
      ["Asset 1 (synthetic)", "captured"],
      ["Asset 2 (synthetic)", "skipped"],
    ]);
    expect(p.rows[0]?.reason).toEqual({ code: "uploading", params: { verified: 0, total: 1 } });
    expect(p.rows[1]?.reason).toEqual({
      code: "skipped",
      params: { reason: "path blocked", more: 0 },
    });
    expect(p.unmatched).toEqual([{ kind: "capture", ref: "Pump P-101" }]);
    expect(p.counted).toBe(2);
  });

  it("shows a verified capture as Uploaded", async () => {
    const run = await dispatchedRun();
    await sendManifest(run.runId, [file("img-0001", `poi:${run.poiIds[0]}`)]);
    await superuser.query(
      "UPDATE app.captures SET state = 'verified', verified_at = now() WHERE run_id = $1",
      [run.runId],
    );
    const p = await read(seed.A.tenantId, run.runId);
    expect(p.rows[0]?.state).toBe("uploaded");
    expect(p.rows[1]?.state).toBe("pending");
  });

  it("answers 404 to another tenant, and for a run the robot started itself", async () => {
    const run = await dispatchedRun();
    await expect(read(seed.B.tenantId, run.runId, seed.B.siteIds[0])).rejects.toMatchObject({
      slug: "not-found",
    });
    await expect(read(seed.B.tenantId, run.runId)).rejects.toMatchObject({ slug: "not-found" });
    const own = randomUUID();
    await superuser.query(
      `INSERT INTO app.mission_runs (id, tenant_id, site_id, robot_id, robot_run_id, assignment_id)
       VALUES ($1, $2, $3, $4, $1, $5)`,
      [own, seed.A.tenantId, seed.A.siteIds[0], seed.A.robotId, assignmentA],
    );
    await expect(read(seed.A.tenantId, own)).rejects.toMatchObject({ slug: "not-found" });
  });

  it("records the read time of a 100-POI run with 1,000 captures (logged, not asserted)", async () => {
    const run = await dispatchedRun(100);
    const entries = Array.from({ length: 1000 }, (_, i) =>
      file(`img-${String(i).padStart(4, "0")}`, `node:${run.nodes[i % 100]}`),
    );
    expect(await sendManifest(run.runId, entries)).toMatchObject({ outcome: "appended" });
    const times: number[] = [];
    for (let n = 0; n < 50; n++) {
      const t0 = performance.now();
      const p = await read(seed.A.tenantId, run.runId);
      times.push(performance.now() - t0);
      expect(p.rows).toHaveLength(100);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)] ?? 0;
    console.info(
      JSON.stringify({ event: "test.run_progress.timing", reads: 50, p95_ms: Math.round(p95) }),
    );
  });
});
