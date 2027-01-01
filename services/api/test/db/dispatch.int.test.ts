// Synthetic test data (CLAUDE.md §5.2): tenants, robots, runs, deliveries, file bytes and
// checksums; the descriptors are the launch ones and the map is the reduced fixture C.
/**
 * F-18a against the real database (design §5, §6): the offered files ingest serves only to the
 * robot a live delivery names, the nightly cleanup keeping what a recent delivery names, and
 * uploads while a dispatched run is open, for that run and for another.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  acceptManifest,
  createCoreDb,
  deliveryFileOpen,
  gcDeliveryFiles,
  openDedicatedClient,
  openUpload,
  type CoreDb,
  type DedicatedClient,
  type Scope,
} from "@humanagi/db";
import type { LiveBus } from "@humanagi/shared/live";
import type { RunManifest } from "@humanagi/shared/manifest";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import { resetTenantTables, seedTwoTenants, type Seeded } from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "./support/connections.js";
import { seedMapSite } from "./support/maps.js";
import { assignKit, attachKit, ensureLaunchCatalogue, seedVisualKit } from "./support/sensors.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let ingest: CoreDb;
let linkClient: DedicatedClient;
let seed: Seeded;
let assignmentA: string;

const live: LiveBus = {
  publish: () => Promise.resolve(),
  subscribe: () => () => undefined,
  close: () => Promise.resolve(),
};

const sha = (b: Buffer): Buffer => createHash("sha256").update(b).digest();

function scope(robotId = seed.A.robotId, tenantId = seed.A.tenantId): Scope {
  return { tenantId, robotId, siteId: seed.A.siteIds[0], correlationId: `test-${randomUUID()}` };
}

/** A run row of robot A (origin robot), as a delivery's parent. */
async function robotRun(): Promise<string> {
  const id = randomUUID();
  await superuser.query(
    `INSERT INTO app.mission_runs (id, tenant_id, site_id, robot_id, robot_run_id, assignment_id)
     VALUES ($1, $2, $3, $4, $1, $5)`,
    [id, seed.A.tenantId, seed.A.siteIds[0], seed.A.robotId, assignmentA],
  );
  return id;
}

/** A delivery of robot A naming `bytes`, created `ageDays` ago, with its file row. */
async function delivery(
  bytes: Buffer,
  o: { ageDays?: number; state?: "offered" | "written" } = {},
): Promise<string> {
  const id = randomUUID();
  const runId = await robotRun();
  await superuser.query(
    `INSERT INTO app.delivery_files (tenant_id, sha256, size, bytes, created_at)
     VALUES ($1, $2, $3, $4, now() - make_interval(days => $5)) ON CONFLICT DO NOTHING`,
    [seed.A.tenantId, sha(bytes), bytes.length, bytes, o.ageDays ?? 0],
  );
  const written = (o.state ?? "offered") === "written";
  await superuser.query(
    `INSERT INTO app.deliveries (id, tenant_id, site_id, robot_id, run_id, request_id,
       request_body_hash, state, files, offer, command_id, command_request_hash, correlation_id,
       requested_seq, dispatched_seq, dispatched_by, deadline, created_at, answered_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '\\x01', $10, $7, 'test', 1, 2, $11,
       now() + interval '2 minutes', now() - make_interval(days => $12),
       CASE WHEN $13 THEN now() END)`,
    [
      id,
      seed.A.tenantId,
      seed.A.siteIds[0],
      seed.A.robotId,
      runId,
      randomUUID(),
      sha(Buffer.from(id)),
      o.state ?? "offered",
      JSON.stringify([
        {
          role: "mission",
          name: "humanagi-m-test.json",
          size: bytes.length,
          sha256: sha(bytes).toString("hex"),
        },
      ]),
      randomUUID(),
      seed.persons.p1,
      o.ageDays ?? 0,
      written,
    ],
  );
  return id;
}

async function fileRows(): Promise<string[]> {
  const r = await superuser.query<{ h: string }>(
    "SELECT encode(sha256, 'hex') AS h FROM app.delivery_files WHERE tenant_id = $1",
    [seed.A.tenantId],
  );
  return r.rows.map((x) => x.h).sort();
}

function manifest(runId: string): RunManifest {
  const id = `img-${runId.slice(0, 8)}`;
  return {
    schema: "humanagi.run-manifest.v1",
    run_id: runId,
    final: false,
    entries: [
      {
        kind: "file",
        file_id: id,
        slot: "visual",
        output: "image",
        poi: "poi-1",
        task: null,
        captured_at: "2027-01-01T12:00:00.000Z",
        pose: null,
        size: 10,
        sha256: sha(Buffer.from(id)).toString("hex"),
        metadata: {},
      },
    ],
  };
}

/** Opens a manifest upload for `runId` and accepts it, as ingest does after read-back. */
async function sendManifest(runId: string) {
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
  return acceptManifest(ingest, live, s, {
    uploadId: opened.uploadId,
    streamId,
    siteId: s.siteId,
    manifest: manifest(runId),
    sha256: sha(Buffer.from(runId)),
    size: 100,
    fileId,
    writeObject: () => Promise.resolve(),
  });
}

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"));
  ingest = createCoreDb(dbConfig("humanagi_ingest"), {
    tenantRole: "humanagi_ingest_rw",
    applicationName: "humanagi-ingest-dispatch-test",
    max: 2,
  });
  linkClient = openDedicatedClient(dbConfig("humanagi_robot_link"), {
    applicationName: "humanagi-robot-link-dispatch-test",
  });
});

afterAll(async () => {
  await linkClient.close();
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

describe("deliveryFileOpen (ingest serves offered files)", () => {
  it("serves a file only to the robot a live delivery names", async () => {
    const bytes = Buffer.from('{"mission_steps":[]}');
    const id = await delivery(bytes);
    const open = (s: Scope, hash = sha(bytes)) =>
      deliveryFileOpen(ingest, s, { deliveryId: id, sha256: hash });
    expect(await open(scope())).toEqual({ status: "ok", bytes });
    // Another robot of the tenant, and the other tenant's robot, are not offered it.
    expect(await open(scope(randomUUID()))).toEqual({ status: "not_offered" });
    expect(await open(scope(seed.B.robotId, seed.B.tenantId))).toEqual({ status: "not_offered" });
    // A hash the delivery does not name.
    expect(await open(scope(), sha(Buffer.from("other")))).toEqual({ status: "not_offered" });
  });

  it("answers closed once the delivery was answered", async () => {
    const bytes = Buffer.from('{"mission_steps":[1]}');
    const id = await delivery(bytes, { state: "written" });
    expect(await deliveryFileOpen(ingest, scope(), { deliveryId: id, sha256: sha(bytes) })).toEqual(
      {
        status: "closed",
      },
    );
  });
});

describe("the nightly cleanup (app.robot_link_delivery_files_gc)", () => {
  it("keeps files a delivery of the last 30 days names and deletes the rest", async () => {
    const recent = Buffer.from("recent (synthetic)");
    const old = Buffer.from("old (synthetic)");
    await delivery(recent, { ageDays: 2, state: "written" });
    await delivery(old, { ageDays: 31, state: "written" });
    const orphan = Buffer.from("orphan (synthetic)");
    await superuser.query(
      `INSERT INTO app.delivery_files (tenant_id, sha256, size, bytes, created_at)
       VALUES ($1, $2, $3, $4, now() - interval '31 days')`,
      [seed.A.tenantId, sha(orphan), orphan.length, orphan],
    );
    // The function visits every tenant, so other files may go too; these two must.
    expect(await gcDeliveryFiles(linkClient)).toBeGreaterThanOrEqual(2);
    expect(await fileRows()).toEqual([sha(recent).toString("hex")]);
  });
});

describe("uploads while a dispatched run is open (F-12 rows unchanged)", () => {
  it("attaches the dispatched run's manifest to its row and accepts another run's", async () => {
    const { siteId: mapSite } = await seedMapSite(superuser, db, seed.A.tenantId, seed.persons.p1);
    const mv = await superuser.query<{ id: string }>(
      "SELECT id FROM app.map_versions WHERE tenant_id = $1 AND site_id = $2 ORDER BY number LIMIT 1",
      [seed.A.tenantId, mapSite],
    );
    const routeId = randomUUID();
    const routeVersionId = randomUUID();
    await superuser.query(
      `INSERT INTO app.routes (id, tenant_id, site_id, name, latest_version, created_by)
       VALUES ($1, $2, $3, 'Dispatch round (synthetic)', 1, $4)`,
      [routeId, seed.A.tenantId, mapSite, seed.persons.p1],
    );
    await superuser.query(
      `INSERT INTO app.route_versions (id, tenant_id, route_id, number, map_version_id,
         engine_version, robot_model, start_node, end_node, stops, legs, length_m, time_s, published_by)
       VALUES ($1, $2, $3, 1, $4, 1, 'A2-W', 0, 0, '[]', '[]', 0, 0, $5)`,
      [routeVersionId, seed.A.tenantId, routeId, mv.rows[0]?.id, seed.persons.p1],
    );
    const dispatched = randomUUID();
    await superuser.query(
      `INSERT INTO app.mission_runs (id, tenant_id, site_id, robot_id, robot_run_id, origin,
         assignment_id, mission_status, route_version_id, map_version_id, mission_sha256, sent,
         dispatched_by)
       VALUES ($1, $2, $3, $4, $1, 'dispatch', $5, 'running', $6, $7, $8, '{}', $9)`,
      [
        dispatched,
        seed.A.tenantId,
        seed.A.siteIds[0],
        seed.A.robotId,
        assignmentA,
        routeVersionId,
        mv.rows[0]?.id,
        sha(Buffer.from("mission")),
        seed.persons.p1,
      ],
    );
    const other = randomUUID();
    expect(await sendManifest(dispatched)).toMatchObject({ outcome: "appended" });
    expect(await sendManifest(other)).toMatchObject({ outcome: "appended" });
    const rows = await superuser.query<{ robot_run_id: string; origin: string }>(
      "SELECT robot_run_id, origin FROM app.mission_runs WHERE robot_id = $1 ORDER BY origin",
      [seed.A.robotId],
    );
    expect(rows.rows).toEqual([
      { robot_run_id: dispatched, origin: "dispatch" },
      { robot_run_id: other, origin: "robot" },
    ]);
  });
});
