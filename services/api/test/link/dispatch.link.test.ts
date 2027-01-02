// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people, robots, the sensor kit, the route
// version, the signing key, the map registry and the mission and graph file bytes.
/**
 * A dispatched run through the stack (F-18a design §7, §9): the run, its delivery and the file
 * bytes are written as api's dispatch writes them (one audited transaction, an offer signed over
 * the manifest bytes), then robot-link offers it to the connected robot, the simulator fetches
 * the files from ingest with Ingest.Fetch and answers WRITTEN, robot-link inserts and sends the
 * dispatch command, and the run moves from dispatched through running to completed.
 *
 * The link stack has no worker, so there are no travel tables and api's dispatch cannot run
 * here; its checks and compiler are covered by the maps stack test (dispatch.maps.test.ts).
 */
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  DeliveryFileRole,
  DeliveryManifest,
  DeliveryOffer,
  type IngestClient,
} from "@humanagi/proto";
import { ingestClient, type SimRobot } from "@humanagi/robot-sim";
import { PgLiveBus } from "@humanagi/db";
import { dispatchRequestHash } from "@humanagi/shared/commands";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedMapSite } from "../db/support/maps.js";
import {
  assignKit,
  attachKit,
  ensureLaunchCatalogue,
  seedVisualKit,
} from "../db/support/sensors.js";
import { uploader } from "../ingest/support.js";
import { syntheticJpeg } from "@humanagi/robot-sim/payloads";
import { dbConfig } from "../db/support/connections.js";
import {
  clients,
  commandAudit,
  commandRow,
  seedFleet,
  simRobot,
  sleep,
  until,
  type Clients,
  type Fleet,
  type LinkRobot,
} from "./support.js";

const INGEST = process.env["INGEST_TARGET"] ?? "ingest:8444";
const TTL_MS = 30_000;
/** gRPC NOT_FOUND (@grpc/grpc-js is not a dependency of api). */
const NOT_FOUND = 5;

/** A test signing key: raw public key and its key ID (first 16 hex of SHA-256 of the raw key). */
function testKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const keyId = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return { raw: new Uint8Array(raw), keyId, sign: (m: Uint8Array) => sign(null, m, privateKey) };
}

const sha256 = (b: Buffer): Buffer => createHash("sha256").update(b).digest();

/** Whether ingest knows the robot's certificate yet: an unknown delivery is NOT_FOUND, not refused. */
function ingestKnows(client: IngestClient): Promise<boolean> {
  return new Promise((resolve) => {
    const call = client.fetch({
      deliveryId: randomUUID(),
      sha256: new Uint8Array(32),
      fromIndex: 0,
    });
    call.on("data", () => undefined);
    call.on("error", (err: { code?: number }) => resolve(err.code === NOT_FOUND));
    call.on("end", () => resolve(false));
  });
}

interface Seeded {
  runId: string;
  deliveryId: string;
  commandId: string;
  missionName: string;
}

/** Writes a dispatched run, its delivery and its files as api's dispatch does (§7). */
async function dispatchAsApi(
  c: Clients,
  fleet: Fleet,
  r: LinkRobot,
  key: ReturnType<typeof testKey>,
  versions: { routeVersionId: string; mapVersionId: string; assignmentId: string },
  opts: { corruptGraph?: boolean; nodes?: number[] } = {},
): Promise<Seeded> {
  const runId = randomUUID();
  const deliveryId = randomUUID();
  const commandId = randomUUID();
  const missionName = `humanagi-m-${runId}.json`;
  const graphName = `humanagi-g-synthetic-v1-${runId.slice(0, 12)}.json`;
  const mission = Buffer.from(
    JSON.stringify({
      mission_id: runId,
      mission_name: missionName,
      mission_steps: [
        { action: "stand_up" },
        ...(opts.nodes ?? [2, 0]).map((n) => ({ action: "navigate", target_node_id: n })),
        { action: "stand_down" },
      ],
    }),
  );
  const graph = Buffer.from(JSON.stringify({ synthetic: true, runId }));
  const files = [
    { role: "mission", name: missionName, bytes: mission },
    { role: "graph", name: graphName, bytes: graph },
  ];
  const manifest = DeliveryManifest.encode({
    deliveryId,
    runId,
    robotId: r.robotId,
    files: files.map((f) => ({
      role:
        f.role === "mission"
          ? DeliveryFileRole.DELIVERY_FILE_ROLE_MISSION
          : DeliveryFileRole.DELIVERY_FILE_ROLE_GRAPH,
      name: f.name,
      size: BigInt(f.bytes.length),
      sha256: sha256(f.bytes),
    })),
  }).finish();
  const offer = DeliveryOffer.encode({
    manifest,
    signature: key.sign(manifest),
    keyId: key.keyId,
  }).finish();
  const missionSha = sha256(mission).toString("hex");
  const commandHash = dispatchRequestHash(r.robotId, {
    commandId,
    issuedAt: new Date(),
    ttlMs: TTL_MS,
    revision: missionSha,
    runId,
    missionName,
  });
  await c.db.tx(
    {
      tenantId: fleet.tenantId,
      requestId: `link-dispatch-${randomUUID()}`,
      personId: fleet.personId,
      actor: { kind: "person" },
    },
    (q) => {
      const dispatched = q.audit({
        action: "missions.run.dispatched",
        target: { kind: "mission_run", id: runId },
        details: {
          site_id: r.siteId,
          robot_id: r.robotId,
          route_version_id: versions.routeVersionId,
          map_version_id: versions.mapVersionId,
          delivery_id: deliveryId,
          command_id: commandId,
          mission_sha256: missionSha,
          graph_sha256: sha256(graph).toString("hex"),
          key_id: key.keyId,
        },
      });
      const requested = q.audit({
        action: "robots.command.issued",
        stage: "requested",
        target: { kind: "robot", id: r.robotId },
        details: { command_id: commandId, verb: "dispatch", ttl_ms: TTL_MS },
      });
      q.afterAudit(async (tail) => {
        for (const f of files) {
          // A corrupted graph: other bytes of the same size stored under the manifest's hash.
          const stored =
            opts.corruptGraph === true && f.role === "graph"
              ? Buffer.alloc(f.bytes.length, 0x2a)
              : f.bytes;
          await tail.query(
            `INSERT INTO app.delivery_files (tenant_id, sha256, size, bytes)
             VALUES (app.current_tenant(), $1, $2, $3) ON CONFLICT (tenant_id, sha256) DO NOTHING`,
            [sha256(f.bytes), stored.length, stored],
          );
        }
        await tail.query(
          `INSERT INTO app.mission_runs (id, tenant_id, site_id, robot_id, robot_run_id, origin,
             assignment_id, mission_status, route_version_id, map_version_id, mission_sha256, sent,
             dispatched_by)
           VALUES ($1, app.current_tenant(), $2, $3, $1, 'dispatch', $4, 'dispatched', $5, $6, $7,
             '{"synthetic": true}', $8)`,
          [
            runId,
            r.siteId,
            r.robotId,
            versions.assignmentId,
            versions.routeVersionId,
            versions.mapVersionId,
            sha256(mission),
            fleet.personId,
          ],
        );
        await tail.query(
          `INSERT INTO app.deliveries (id, tenant_id, site_id, robot_id, run_id, request_id,
             request_body_hash, files, offer, command_id, command_request_hash, correlation_id,
             requested_seq, dispatched_seq, dispatched_by, deadline)
           VALUES ($1, app.current_tenant(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
             $14, now() + interval '2 minutes')`,
          [
            deliveryId,
            r.siteId,
            r.robotId,
            runId,
            randomUUID(),
            sha256(Buffer.from("synthetic request body")),
            JSON.stringify(
              files.map((f) => ({
                role: f.role,
                name: f.name,
                size: f.bytes.length,
                sha256: sha256(f.bytes).toString("hex"),
              })),
            ),
            Buffer.from(offer),
            commandId,
            commandHash,
            `link-${runId.slice(0, 8)}`,
            tail.seqOf(requested).toString(),
            tail.seqOf(dispatched).toString(),
            fleet.personId,
          ],
        );
      });
      return Promise.resolve();
    },
  );
  const bus = new PgLiveBus(dbConfig("humanagi_api"), {
    applicationName: "humanagi-link-test-pub",
  });
  try {
    await bus.publish({
      v: 1,
      type: "robot.delivery.queued",
      tenantId: fleet.tenantId,
      siteId: r.siteId,
      robotId: r.robotId,
      at: new Date().toISOString(),
    });
  } finally {
    await bus.close();
  }
  return { runId, deliveryId, commandId, missionName };
}

async function runRow(c: Clients, runId: string) {
  const res = await c.superuser.query<{
    mission_status: string;
    mission_reason: string | null;
  }>("SELECT mission_status, mission_reason FROM app.mission_runs WHERE id = $1", [runId]);
  return res.rows[0];
}

async function deliveryRow(c: Clients, id: string) {
  const res = await c.superuser.query<{ state: string; reason: string | null }>(
    "SELECT state, reason FROM app.deliveries WHERE id = $1",
    [id],
  );
  return res.rows[0];
}

let c: Clients;
let fleet: Fleet;
let robot: LinkRobot;
let sim: SimRobot | undefined;
let versions: { routeVersionId: string; mapVersionId: string; assignmentId: string };

beforeAll(async () => {
  c = await clients();
  fleet = await seedFleet(c, 1, "dispatch");
  const first = fleet.robots[0];
  if (!first) throw new Error("no robot seeded");
  robot = first;
  await ensureLaunchCatalogue(c.superuser);
  // A visual kit attached to the robot, so it can upload into its dispatched runs (Goal 7).
  const assignmentId = await assignKit(
    c.platform,
    await seedVisualKit(c.superuser),
    fleet.tenantId,
  );
  await attachKit(
    c.db,
    {
      tenantId: fleet.tenantId,
      siteId: robot.siteId,
      robotId: robot.robotId,
      personId: fleet.personId,
    },
    assignmentId,
  );
  // A published map version and a route version on it, for the run's references only.
  const { siteId: mapSite } = await seedMapSite(c.superuser, c.db, fleet.tenantId, fleet.personId);
  const mv = await c.superuser.query<{ id: string }>(
    "SELECT id FROM app.map_versions WHERE tenant_id = $1 AND site_id = $2 ORDER BY number LIMIT 1",
    [fleet.tenantId, mapSite],
  );
  const mapVersionId = mv.rows[0]?.id ?? "";
  const routeId = randomUUID();
  await c.superuser.query(
    `INSERT INTO app.routes (id, tenant_id, site_id, name, latest_version, created_by)
     VALUES ($1, $2, $3, 'Link round (synthetic)', 1, $4)`,
    [routeId, fleet.tenantId, mapSite, fleet.personId],
  );
  const routeVersionId = randomUUID();
  await c.superuser.query(
    `INSERT INTO app.route_versions (id, tenant_id, route_id, number, map_version_id,
       engine_version, robot_model, start_node, end_node, stops, legs, length_m, time_s,
       published_by)
     VALUES ($1, $2, $3, 1, $4, 1, 'A2-W', 0, 0, '[]', '[]', 0, 0, $5)`,
    [routeVersionId, fleet.tenantId, routeId, mapVersionId, fleet.personId],
  );
  versions = { routeVersionId, mapVersionId, assignmentId };
  const probe = ingestClient(INGEST, robot.files, "ingest");
  try {
    await until(async () => {
      if (await ingestKnows(probe)) return true;
      await sleep(1_000);
      return false;
    }, 60_000);
  } finally {
    probe.close();
  }
}, 180_000);

afterAll(async () => {
  await sim?.stop();
  await c.close();
});

async function connected(keyId: string): Promise<void> {
  await until(async () => {
    const r = await c.superuser.query<{ signing_key_ids: string[] }>(
      "SELECT signing_key_ids FROM app.robot_presence WHERE robot_id = $1 AND connected",
      [robot.robotId],
    );
    return r.rows[0]?.signing_key_ids.includes(keyId) ?? false;
  }, 30_000);
}

async function settled(deliveryId: string): Promise<void> {
  await until(async () => (await deliveryRow(c, deliveryId))?.state !== "offered", 30_000);
}

async function completed(seeded: Seeded): Promise<void> {
  await until(async () => (await commandRow(c.superuser, seeded.commandId)) !== undefined, 30_000);
  await until(async () => (await runRow(c, seeded.runId))?.mission_status === "completed", 60_000);
  expect(await runRow(c, seeded.runId)).toEqual({
    mission_status: "completed",
    mission_reason: null,
  });
  expect((await commandRow(c.superuser, seeded.commandId))?.state).toBe("completed");
}

describe("a dispatched run through robot-link, ingest and the simulator (F-18a)", () => {
  const key = testKey();

  it("offers, fetches, writes, dispatches and completes", async () => {
    sim = simRobot(robot, {
      waypointMs: 300,
      // F-18b: step counts as today's agent reports them, stored with unit step.
      reportSteps: true,
      delivery: {
        keys: { [key.keyId]: key.raw },
        registry: [{ mapId: randomUUID(), pcdFile: "synthetic.pcd", pcdDir: "/synthetic/maps" }],
        ingest: () => ingestClient(INGEST, robot.files, "ingest"),
      },
    });
    await sim.start();
    await connected(key.keyId);
    // F-18b: Hello's agent kind is on presence.
    const kind = await c.superuser.query<{ agent_kind: string | null }>(
      "SELECT agent_kind FROM app.robot_presence WHERE robot_id = $1",
      [robot.robotId],
    );
    expect(kind.rows[0]?.agent_kind).toBe("simulator");
    // The registry the robot reported after its inventory.
    await until(async () => {
      const r = await c.superuser.query(
        "SELECT 1 FROM app.robot_map_registries WHERE robot_id = $1",
        [robot.robotId],
      );
      return r.rowCount === 1;
    }, 30_000);

    const seeded = await dispatchAsApi(c, fleet, robot, key, versions);
    await settled(seeded.deliveryId);
    expect(await deliveryRow(c, seeded.deliveryId)).toEqual({ state: "written", reason: null });
    expect(sim.deliveries?.graphs.size).toBe(1);

    // robot-link inserted the dispatch command and the robot ran it to the end.
    await completed(seeded);
    const stages = (await commandAudit(c.superuser, fleet.tenantId, seeded.commandId)).map(
      (a) => a.stage,
    );
    expect(stages[0]).toBe("requested");
    expect(stages).toContain("completed");
    const written = await c.superuser.query(
      `SELECT 1 FROM app.audit_events WHERE tenant_id = $1
         AND action = 'missions.run.delivery_written' AND target_id = $2`,
      [fleet.tenantId, seeded.runId],
    );
    expect(written.rowCount).toBe(1);
    // F-18b: the run's step counts were recorded with their unit.
    await until(async () => {
      const steps = await c.superuser.query(
        `SELECT 1 FROM app.robot_state_changes
         WHERE robot_id = $1 AND progress_unit = 'step' AND progress_total > 0`,
        [robot.robotId],
      );
      return (steps.rowCount ?? 0) > 0;
    }, 30_000);
  }, 180_000);

  it("rejects a file whose bytes differ from the manifest and fails the run", async () => {
    const seeded = await dispatchAsApi(c, fleet, robot, key, versions, { corruptGraph: true });
    await settled(seeded.deliveryId);
    expect(await deliveryRow(c, seeded.deliveryId)).toEqual({
      state: "rejected",
      reason: "hash_mismatch",
    });
    expect(await runRow(c, seeded.runId)).toEqual({
      mission_status: "failed",
      mission_reason: "delivery_rejected_hash_mismatch",
    });
    // No dispatch command was inserted for it.
    expect(await commandRow(c.superuser, seeded.commandId)).toBeUndefined();
    const failed = await c.superuser.query(
      `SELECT 1 FROM app.audit_events WHERE tenant_id = $1
         AND action = 'missions.run.failed' AND target_id = $2`,
      [fleet.tenantId, seeded.runId],
    );
    expect(failed.rowCount).toBe(1);
  }, 120_000);

  it("offers again when the robot reconnects, and the run completes", async () => {
    await sim?.stop();
    const seeded = await dispatchAsApi(c, fleet, robot, key, versions);
    await sleep(1_000);
    expect((await deliveryRow(c, seeded.deliveryId))?.state).toBe("offered");
    await sim?.start();
    await connected(key.keyId);
    await settled(seeded.deliveryId);
    expect(await deliveryRow(c, seeded.deliveryId)).toEqual({ state: "written", reason: null });
    await completed(seeded);
  }, 180_000);

  it("runs offline and uploads afterwards into the run created at dispatch (Goal 7)", async () => {
    // Ten navigate steps at 300 ms: the robot is offline for most of the run.
    const seeded = await dispatchAsApi(c, fleet, robot, key, versions, {
      nodes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 0],
    });
    await until(
      async () => (await commandRow(c.superuser, seeded.commandId))?.state === "accepted",
      30_000,
    );
    sim?.offlineFor(2_000);
    await until(
      async () => (await runRow(c, seeded.runId))?.mission_status === "completed",
      60_000,
    );

    // The robot's captures, uploaded after the run, attach to the dispatched run's row.
    const { up } = uploader(robot);
    try {
      up.capture(seeded.runId, {
        data: syntheticJpeg(),
        slot: "visual",
        output: "image",
        poi: "1",
      });
      up.finish(seeded.runId);
      await until(async () => {
        const r = await c.superuser.query<{ data_status: string }>(
          "SELECT data_status FROM app.mission_runs WHERE id = $1",
          [seeded.runId],
        );
        return r.rows[0]?.data_status === "all_accounted_for";
      }, 60_000);
    } finally {
      await up.stop();
    }
    const rows = await c.superuser.query<{ n: number; origin: string }>(
      `SELECT count(*)::int AS n, min(origin) AS origin FROM app.mission_runs
       WHERE robot_id = $1 AND robot_run_id = $2`,
      [robot.robotId, seeded.runId],
    );
    expect(rows.rows[0]).toEqual({ n: 1, origin: "dispatch" });
    expect(await runRow(c, seeded.runId)).toEqual({
      mission_status: "completed",
      mission_reason: null,
    });
  }, 180_000);
});
