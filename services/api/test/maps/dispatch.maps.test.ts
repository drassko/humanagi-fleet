// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people, the robot, its presence, map
// registry and sensor kit, the POI and the route; the cloud and graph are the real reduced
// fixture C with its identity header (packages/shared/fixtures/maps/site-c-header).
/**
 * Route dispatch against the running stack (F-18a design §5, §7): the checks in order, then a
 * dispatch that stores the run, its delivery and the file bytes in one audited transaction, with
 * an offer signed by api's key over the manifest bytes; a repeat returns the same run, another
 * body conflicts, and a second dispatch to the busy robot is refused.
 */
import { createPublicKey, randomUUID, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { DeliveryManifest, DeliveryOffer } from "@humanagi/proto";
import type { StoredLeg } from "@humanagi/shared/routes";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { publishSeedVersion } from "../db/support/maps.js";
import { assignKit, attachKit, ensureLaunchCatalogue, seedKit } from "../db/support/sensors.js";
import {
  call,
  fixture,
  gridDone,
  importMap,
  stack,
  tenant,
  type Stack,
  type Tenant,
} from "./support.js";

/** The public half of the dev signing key api signs with (mounted read-only into maps-test). */
const PUBLIC_KEY = process.env["SIGNING_PUBLIC_KEY"] ?? "/etc/humanagi/signing-key.pub";
const ROBOT_MAP_ID = "5501e84f-09b6-588c-9b3f-0ce699f91efe";

let s: Stack;
let t: Tenant;
let site: string;
let routeId: string;
let robotId: string;
let keyId: string;
const poiId = randomUUID();

const check = (robot = robotId) =>
  call<{ refusals: { code: string }[]; mapVersion: number | null; thermalRange: unknown }>(
    t,
    "GET",
    `/v1/sites/${site}/routes/${routeId}/versions/1/dispatch-check?robotId=${robot}`,
  );

const firstRefusal = async (): Promise<string | undefined> =>
  (await check()).body.refusals[0]?.code;

async function presence(fields: Record<string, unknown>): Promise<void> {
  const cols = Object.keys(fields);
  await s.superuser.query(
    `UPDATE app.robot_presence SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(", ")}
     WHERE robot_id = $1`,
    [robotId, ...Object.values(fields)],
  );
}

async function leg(number: number, from: number, to: number): Promise<StoredLeg> {
  const started = Date.now();
  for (;;) {
    const res = await call<StoredLeg>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/${number}/route-leg?from=${from}&to=${to}`,
    );
    if (res.status === 200) {
      const { nodes, anchors, hops, lengthM, timeS } = res.body;
      return { from, to, nodes, anchors, hops, lengthM, timeS };
    }
    expect(res.status).toBe(409);
    if (Date.now() - started > 60_000) throw new Error(`tables of version ${number} still pending`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

beforeAll(async () => {
  s = await stack();
  t = await tenant(s);
  site = t.sites[0];
  const { result } = await importMap(
    t,
    site,
    fixture("site-c/cloud.pcd"),
    fixture("site-c-header/graph.json"),
  );
  expect(result.state).toBe("committed");
  await gridDone(t, site, 1);
  const number = await publishSeedVersion(
    s.superuser,
    s.db,
    t.tenantId,
    t.personId,
    site,
    (doc) => ({
      ...doc,
      nodes: doc.nodes.map((n) => (n.id === 7 ? { ...n, dock: true } : n)),
      pois: [
        ...doc.pois,
        { id: poiId, nodeId: 5, name: "Pump P-5", sensorPlatformType: null, aim: [], tasks: {} },
      ],
    }),
  );
  // The route 0 → POI at 5 → dock 7, published as r1 for A2-W robots.
  const created = await call<{ id: string }>(t, "POST", `/v1/sites/${site}/routes`, {
    name: "Pump round",
  });
  routeId = created.body.id;
  const draft = await call<{ revision: number; fencing: number }>(
    t,
    "POST",
    `/v1/sites/${site}/routes/${routeId}/draft`,
  );
  const items = [await leg(number, 0, 5), await leg(number, 5, 7)];
  expect(
    (
      await call(t, "PUT", `/v1/sites/${site}/routes/${routeId}/draft`, {
        revision: draft.body.revision,
        fencing: draft.body.fencing,
        document: {
          robotModel: "A2-W",
          startNode: 0,
          endNode: 7,
          stops: [{ poiId }],
          plan: null,
          legs: { versionNumber: number, items },
        },
      })
    ).status,
  ).toBe(200);
  const published = await call(t, "POST", `/v1/sites/${site}/routes/${routeId}/draft/publish`, {
    fencing: draft.body.fencing,
  });
  expect(published.status).toBe(201);

  // The robot: an A2-W at the site, offline and with old software until a test says otherwise.
  const robot = await s.superuser.query<{ id: string }>(
    `INSERT INTO app.robots (tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
     VALUES ($1, $2, 'Q-07', (SELECT id FROM app.robot_models WHERE code = 'A2-W'), $3, 'inspection', $4)
     RETURNING id`,
    [t.tenantId, site, `SN-${randomUUID()}`, t.personId],
  );
  robotId = robot.rows[0]?.id ?? "";
  await s.superuser.query(
    `INSERT INTO app.robot_presence (tenant_id, robot_id, site_id, connected, activity, agent_kind)
     VALUES ($1, $2, $3, false, 'idle', 'shim')`,
    [t.tenantId, robotId, site],
  );
  await ensureLaunchCatalogue(s.superuser);
  const assignment = await assignKit(s.platform, await seedKit(s.superuser), t.tenantId);
  await attachKit(
    s.db,
    { tenantId: t.tenantId, siteId: site, robotId, personId: t.personId },
    assignment,
  );

  const raw = createPublicKey(readFileSync(PUBLIC_KEY))
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  const { createHash } = await import("node:crypto");
  keyId = createHash("sha256").update(raw).digest("hex").slice(0, 16);
}, 180_000);

afterAll(async () => {
  await s.close();
});

describe("route dispatch through the stack (F-18a §5)", () => {
  it("refuses in check order, each with its code, until the robot can take the route", async () => {
    expect(await firstRefusal()).toBe("robot_offline");
    await presence({ connected: true, online_until: new Date(Date.now() + 3_600_000) });
    expect(await firstRefusal()).toBe("robot_software");
    await presence({ features: ["delivery_v1"] });
    expect(await firstRefusal()).toBe("no_signing_key");
    await presence({ signing_key_ids: [keyId] });
    expect(await firstRefusal()).toBe("no_point_cloud");
    await s.superuser.query(
      `INSERT INTO app.robot_map_registries (tenant_id, robot_id, entries)
       VALUES ($1, $2, $3::jsonb)`,
      [
        t.tenantId,
        robotId,
        JSON.stringify([
          { mapId: ROBOT_MAP_ID, pcdFile: "site-c.pcd", pcdDir: "/home/unitree/map" },
        ]),
      ],
    );
    const ok = await check();
    expect(ok.body.refusals).toEqual([]);
    expect(ok.body.mapVersion).toBe(2);
    expect(ok.body.thermalRange).toEqual({
      values: ["M20-100", "0-250", "150-900"],
      default: "150-900",
    });
  });

  it("dispatches: one run, one delivery, the bytes, and an offer signed over the manifest", async () => {
    const requestId = randomUUID();
    const url = `/v1/sites/${site}/routes/${routeId}/versions/1/dispatches`;
    const res = await call<{ runId: string }>(t, "POST", url, { robotId, requestId });
    expect(res.status).toBe(202);
    const runId = res.body.runId;

    const run = await s.superuser.query<{
      origin: string;
      mission_status: string;
      robot_run_id: string;
      agent_kind: string | null;
    }>(
      "SELECT origin, mission_status, robot_run_id, agent_kind FROM app.mission_runs WHERE id = $1",
      [runId],
    );
    // F-18b §6: the run keeps the agent kind presence had at dispatch (rule 7 of the POI fold).
    expect(run.rows[0]).toEqual({
      origin: "dispatch",
      mission_status: "dispatched",
      robot_run_id: runId,
      agent_kind: "shim",
    });

    const d = (
      await s.superuser.query<{
        state: string;
        offer: Buffer;
        files: { role: string; name: string; sha256: string }[];
      }>("SELECT state, offer, files FROM app.deliveries WHERE run_id = $1", [runId])
    ).rows[0];
    expect(d?.state).toBe("offered");
    const offer = DeliveryOffer.decode(d?.offer ?? Buffer.alloc(0));
    expect(offer.keyId).toBe(keyId);
    expect(
      verify(null, offer.manifest, createPublicKey(readFileSync(PUBLIC_KEY)), offer.signature),
    ).toBe(true);
    const manifest = DeliveryManifest.decode(offer.manifest);
    expect(manifest.runId).toBe(runId);
    expect(manifest.robotId).toBe(robotId);
    expect(manifest.files.map((f) => Buffer.from(f.sha256).toString("hex"))).toEqual(
      d?.files.map((f) => f.sha256),
    );

    const mission = d?.files.find((f) => f.role === "mission");
    const bytes = (
      await s.superuser.query<{ bytes: Buffer }>(
        "SELECT bytes FROM app.delivery_files WHERE sha256 = $1",
        [Buffer.from(mission?.sha256 ?? "", "hex")],
      )
    ).rows[0]?.bytes;
    const compiled = JSON.parse(bytes?.toString("utf8") ?? "{}") as {
      mission_id: string;
      mission_steps: Record<string, unknown>[];
    };
    expect(compiled.mission_id).toBe(runId);
    expect(compiled.mission_steps[1]).toMatchObject({
      action: "relocate",
      map_file: "/home/unitree/map/site-c.pcd",
      init_node_id: 0,
    });
    expect(String(compiled.mission_steps[1]?.["graph_file"])).toMatch(
      /^\/var\/lib\/humanagi-graphs\/humanagi-g-/,
    );

    const audit = await s.superuser.query<{ action: string; stage: string }>(
      `SELECT action, stage FROM app.audit_events WHERE tenant_id = $1
       AND action IN ('missions.run.dispatched', 'robots.command.issued') ORDER BY seq`,
      [t.tenantId],
    );
    expect(audit.rows).toEqual([
      { action: "missions.run.dispatched", stage: "done" },
      { action: "robots.command.issued", stage: "requested" },
    ]);

    // A repeat returns the same run; another body with the same ID conflicts.
    const again = await call<{ runId: string }>(t, "POST", url, { robotId, requestId });
    expect(again.status).toBe(200);
    expect(again.body.runId).toBe(runId);
    const other = await call(t, "POST", url, { robotId, requestId, thermalRange: "0-250" });
    expect(other.status).toBe(409);
    // A second dispatch to the busy robot is refused.
    const second = await call<{ type: string }>(t, "POST", url, {
      robotId,
      requestId: randomUUID(),
    });
    expect(second.status).toBe(409);
    expect(second.body.type).toBe("urn:humanagi:problem:run-active");

    // The run page reads it.
    const view = await call<{ missionStatus: string; delivery: { state: string } | null }>(
      t,
      "GET",
      `/v1/sites/${site}/runs/${runId}`,
    );
    expect(view.status).toBe(200);
    expect(view.body.missionStatus).toBe("dispatched");
    expect(view.body.delivery?.state).toBe("offered");
  });
});
