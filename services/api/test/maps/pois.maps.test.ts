// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people, robots, kits, POI names and aims;
// the cloud and graph are the real reduced fixture C (packages/shared/fixtures/maps), and the
// sensor descriptors are the real launch descriptors (packages/sensor-schema/descriptors).
/**
 * Points of interest against the running stack (F-15b plan item 12; design TP §2–§6): the
 * console's calls through Nginx, the worker's map.publish job, and robot reviews.
 */
import { randomUUID } from "node:crypto";
import type { DocPoi, MapDocument } from "@humanagi/shared/maps/editor";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED, seedRobot } from "../db/fixtures/synthetic/tenants.js";
import { assignKit, ensureLaunchCatalogue, seedKit, withdrawKit } from "../db/support/sensors.js";
import {
  BASE,
  call,
  fixture,
  gridDone,
  importMap,
  stack,
  tenant,
  type Stack,
  type Tenant,
} from "./support.js";

let s: Stack;

beforeAll(async () => {
  s = await stack();
  await ensureLaunchCatalogue(s.superuser);
});

afterAll(async () => {
  await s.close();
});

const cloudC = fixture("site-c/cloud.pcd");
const graphC = fixture("site-c/graph.json");
const KIT = { id: "humanagi.a2w-inspection-kit", major: 1 };

interface Draft {
  mapId: string;
  revision: number;
  fencing: number;
  document: MapDocument;
}
interface Findings {
  blocking: { rule: string; id: string }[];
  inheritable: { rule: string; id: string }[];
  warnings: { rule: string; id: string }[];
}

const draftUrl = (site: string, mapId: string) => `/v1/sites/${site}/maps/${mapId}/draft`;
const pump = (id: string, panDeg = -20): DocPoi => ({
  id,
  nodeId: 6,
  name: "Pump P-101",
  sensorPlatformType: KIT,
  aim: [{ gimbal: { panDeg, tiltDeg: 0 }, capture: ["thermal"] }],
  tasks: {},
});
const valve = (id: string): DocPoi => ({
  id,
  nodeId: 9,
  name: "Valve V-7",
  sensorPlatformType: null,
  aim: [],
  tasks: {},
});

/** Fixture C imported at site 1 with its grid, a kit assigned to the tenant, the draft open. */
async function opened(
  t: Tenant,
): Promise<{ site: string; mapId: string; kitId: string; draft: Draft }> {
  const site = t.sites[0];
  const { result } = await importMap(t, site, cloudC, graphC);
  expect(result.state).toBe("committed");
  await gridDone(t, site, 1);
  const kitId = await seedKit(s.superuser);
  await assignKit(s.platform, kitId, t.tenantId);
  const mapId = (await call<{ currentMapId: string }>(t, "GET", `/v1/sites/${site}/maps`)).body
    .currentMapId;
  const draft = (await call<Draft>(t, "POST", draftUrl(site, mapId))).body;
  return { site, mapId, kitId, draft };
}

async function save(t: Tenant, site: string, d: Draft, document: unknown) {
  return call<{ revision: number; type?: string }>(t, "PUT", draftUrl(site, d.mapId), {
    revision: d.revision,
    fencing: d.fencing,
    document,
  });
}

async function reread(t: Tenant, site: string, mapId: string): Promise<Draft> {
  return (await call<Draft>(t, "GET", draftUrl(site, mapId))).body;
}

async function findings(t: Tenant, site: string, mapId: string): Promise<Findings> {
  return (await call<Findings>(t, "GET", `${draftUrl(site, mapId)}/findings`)).body;
}

async function publish(t: Tenant, site: string, mapId: string): Promise<number> {
  const d = await reread(t, site, mapId);
  const f = await findings(t, site, mapId);
  const res = await call<{ publishId: string }>(t, "POST", `${draftUrl(site, mapId)}/publish`, {
    fencing: d.fencing,
    revision: d.revision,
    acknowledged: f.inheritable.map((x) => `${x.rule}:${x.id}`),
  });
  expect(res.status).toBe(202);
  const started = Date.now();
  for (;;) {
    const p = await call<{ state: string; versionNumber: number | null }>(
      t,
      "GET",
      `/v1/sites/${site}/map-publishes/${res.body.publishId}`,
    );
    if (p.body.state !== "queued") {
      expect(p.body.state).toBe("committed");
      return p.body.versionNumber ?? 0;
    }
    if (Date.now() - started > 60_000) throw new Error("publish still queued");
    await new Promise((r) => setTimeout(r, 500));
  }
}

const rules = (list: { rule: string }[]) => list.map((f) => f.rule).sort();

describe("points of interest through the stack (CUJ 1, CUJ 2)", () => {
  it("places POIs, checks the aim against the kit, publishes the placements", async () => {
    const t = await tenant(s);
    const { site, mapId, draft } = await opened(t);
    const types = await call<{ items: { id: string; held: boolean; gimbal: unknown }[] }>(
      t,
      "GET",
      `/v1/sites/${site}/sensor-platform-types`,
    );
    expect(types.body.items).toContainEqual(expect.objectContaining({ id: KIT.id, held: true }));

    const pumpId = randomUUID();
    const valveId = randomUUID();
    const saved = await save(t, site, draft, {
      ...draft.document,
      pois: [pump(pumpId), valve(valveId)],
    });
    expect(saved.status).toBe(200);
    const f = await findings(t, site, mapId);
    expect(f.blocking).toEqual([]);
    expect(rules(f.warnings)).toEqual(expect.arrayContaining(["aim_gimbal_mount", "poi_no_aim"]));

    let d = await reread(t, site, mapId);
    expect(
      (await save(t, site, d, { ...d.document, pois: [pump(pumpId, 70), valve(valveId)] })).status,
    ).toBe(200);
    expect(rules((await findings(t, site, mapId)).blocking)).toEqual(["aim_gimbal_limit"]);
    d = await reread(t, site, mapId);
    expect(
      (await save(t, site, d, { ...d.document, pois: [pump(pumpId), valve(valveId)] })).status,
    ).toBe(200);

    const n = await publish(t, site, mapId);
    const placed = await call<{ items: { poiId: string; nodeId: number; name: string }[] }>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/${n}/pois`,
    );
    expect(placed.body.items.map((p) => [p.poiId, p.nodeId, p.name])).toEqual([
      [pumpId, 6, "Pump P-101"],
      [valveId, 9, "Valve V-7"],
    ]);
    const version = await call<{ poiCount: number }>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/${n}`,
    );
    expect(version.body.poiCount).toBe(2);
  });

  it("refuses an older editor's save and malformed POIs at save", async () => {
    const t = await tenant(s);
    const { site, draft } = await opened(t);
    const old: Record<string, unknown> = { ...draft.document };
    delete old["pois"];
    const outdated = await save(t, site, draft, old);
    expect(outdated.status).toBe(409);
    expect(outdated.body.type).toBe("urn:humanagi:problem:draft-outdated-editor");
    const nowhere = await save(t, site, draft, {
      ...draft.document,
      pois: [{ ...pump(randomUUID()), nodeId: 999_999 }],
    });
    expect(nowhere.status).toBe(400);
    const twice = await save(t, site, draft, {
      ...draft.document,
      pois: [pump(randomUUID()), { ...valve(randomUUID()), nodeId: 6 }],
    });
    expect(twice.status).toBe(400);
  });

  it("keeps checking a withdrawn kit's POIs against the catalogue", async () => {
    const t = await tenant(s);
    const { site, mapId, kitId, draft } = await opened(t);
    await save(t, site, draft, { ...draft.document, pois: [pump(randomUUID(), 70)] });
    await withdrawKit(s.platform, kitId, t.tenantId);
    expect(rules((await findings(t, site, mapId)).blocking)).toEqual(["aim_gimbal_limit"]);
    const types = await call<{ items: unknown[] }>(
      t,
      "GET",
      `/v1/sites/${site}/sensor-platform-types`,
    );
    expect(types.body.items).toEqual([]);
  });
});

describe("capture settings through the stack (F-15d CUJ 1, CUJ 2)", () => {
  const settings = { thermal: { action: "capture", params: { emissivity: 0.85 } } };

  it("publishes changed settings with their effective values, and reopens only the changes", async () => {
    const t = await tenant(s);
    const { site, mapId, draft } = await opened(t);
    const id = randomUUID();
    expect(
      (await save(t, site, draft, { ...draft.document, pois: [{ ...pump(id), tasks: settings }] }))
        .status,
    ).toBe(200);
    expect((await findings(t, site, mapId)).blocking).toEqual([]);
    const n = await publish(t, site, mapId);

    const placed = await call<{ items: { poiId: string; tasks: Record<string, unknown> }[] }>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/${n}/pois`,
    );
    expect(placed.body.items.find((p) => p.poiId === id)?.tasks).toEqual({
      thermal: {
        action: "capture",
        params: { emissivity: 0.85 },
        effective: {
          emissivity: 0.85,
          frames: 1,
          interval_ms: 6000,
          reflected_temp_c: null,
          transmissivity: 1,
        },
        sensorType: { id: "optris.pi-thermal", version: "1.0" },
      },
    });
    const audit = await s.superuser.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM app.audit_events
       WHERE action = 'maps.publish.requested' AND stage = 'requested' AND details ->> 'map_id' = $1
       ORDER BY seq`,
      [mapId],
    );
    expect(audit.rows[0]?.details).toMatchObject({ pois_added: 1, poi_settings_changed: 0 });

    // Discarding the draft reopens it from the version: only the changed value comes back.
    const held = await reread(t, site, mapId);
    const reopened = await call<Draft>(t, "DELETE", draftUrl(site, mapId), {
      fencing: held.fencing,
    });
    expect(reopened.status).toBe(200);
    expect(reopened.body.document.pois.find((p) => p.id === id)?.tasks).toEqual(settings);

    // A settings-only change counts in the next publish's audit.
    const changed = {
      thermal: { action: "capture", params: { emissivity: 0.85, frames: 5 } },
    };
    expect(
      (
        await save(t, site, reopened.body, {
          ...reopened.body.document,
          pois: reopened.body.document.pois.map((p) =>
            p.id === id ? { ...p, tasks: changed } : p,
          ),
        })
      ).status,
    ).toBe(200);
    await publish(t, site, mapId);
    const second = await s.superuser.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM app.audit_events
       WHERE action = 'maps.publish.requested' AND stage = 'requested' AND details ->> 'map_id' = $1
       ORDER BY seq DESC LIMIT 1`,
      [mapId],
    );
    expect(second.rows[0]?.details).toMatchObject({ pois_changed: 1, poi_settings_changed: 1 });
  });

  it("refuses a save without tasks, or with settings for a slot nothing captures", async () => {
    const t = await tenant(s);
    const { site, draft } = await opened(t);
    const bare: Partial<DocPoi> = pump(randomUUID());
    delete bare.tasks;
    const old = await save(t, site, draft, { ...draft.document, pois: [bare] });
    expect(old.status).toBe(409);
    expect(old.body.type).toBe("urn:humanagi:problem:draft-outdated-editor");
    const stray = await save(t, site, draft, {
      ...draft.document,
      pois: [{ ...pump(randomUUID()), tasks: { visual: { action: "capture", params: {} } } }],
    });
    expect(stray.status).toBe(409);
    expect(stray.body.type).toBe("urn:humanagi:problem:draft-outdated-editor");
  });

  it("refuses to publish a blocking capture-settings finding", async () => {
    const t = await tenant(s);
    const { site, mapId, draft } = await opened(t);
    await save(t, site, draft, {
      ...draft.document,
      pois: [
        {
          ...pump(randomUUID()),
          tasks: { thermal: { action: "capture", params: { interval_ms: -5 } } },
        },
      ],
    });
    const f = await findings(t, site, mapId);
    expect(rules(f.blocking)).toEqual(["task_param_range"]);
    const d = await reread(t, site, mapId);
    const res = await call<{ type: string; reasons: { code: string }[] }>(
      t,
      "POST",
      `${draftUrl(site, mapId)}/publish`,
      { fencing: d.fencing, revision: d.revision, acknowledged: [] },
    );
    expect(res.status).toBe(422);
    expect(res.body.type).toBe("urn:humanagi:problem:findings-block");
    expect(res.body.reasons.map((r) => r.code)).toEqual(["task_param_range"]);
  });
});

describe("robot reviews and POIs (CUJ 3)", () => {
  it("refuses to take a robot's deletion of a node that carries a POI", async () => {
    const t = await tenant(s);
    const { site, mapId, draft } = await opened(t);
    await save(t, site, draft, { ...draft.document, pois: [pump(randomUUID())] });
    const n = await publish(t, site, mapId);
    const { robotId } = await s.db.tx(
      { tenantId: t.tenantId, requestId: `test-${randomUUID()}`, actor: { kind: "system" } },
      (q) => seedRobot(q, t.tenantId, site, t.personId, `Q 03/${randomUUID().slice(0, 4)}`),
      SEED,
    );
    const res = await fetch(`${BASE}/v1/sites/${site}/map-versions/${n}/handovers`, {
      method: "POST",
      headers: {
        cookie: `__Host-hf_session=${t.cookie}`,
        "x-hf-context": `tenant:${t.tenantId}`,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ robotId }),
    });
    expect(res.status).toBe(200);
    const file = JSON.parse(await res.text()) as { graph: { id: number; neighbors: number[] }[] };
    const edited = {
      ...file,
      graph: file.graph
        .filter((x) => x.id !== 6)
        .map((x) => ({ ...x, neighbors: x.neighbors.filter((y) => y !== 6) })),
    };
    const created = await call<{ id: string }>(t, "POST", `/v1/sites/${site}/robot-reviews`, {
      robotId,
      graph: {
        fileName: "robot.json",
        fileBase64: Buffer.from(JSON.stringify(edited, null, 4)).toString("base64"),
      },
    });
    expect(created.status).toBe(201);
    const review = await call<{
      draftRevision: number | null;
      conflicts: { key: string; reason: string }[];
    }>(t, "GET", `/v1/sites/${site}/robot-reviews/${created.body.id}`);
    expect(review.body.conflicts).toContainEqual(
      expect.objectContaining({ key: "node:6", reason: "poi_node_deleted" }),
    );
    const accepted = await call<{ reasons: { code: string }[] }>(
      t,
      "POST",
      `/v1/sites/${site}/robot-reviews/${created.body.id}/accept`,
      { draftRevision: review.body.draftRevision, accept: [], choices: { "node:6": "robot" } },
    );
    expect(accepted.status).toBe(422);
    expect(accepted.body.reasons[0]?.code).toBe("poi_on_node");
  });
});

/** A verified capture of the robot's run at the site, written as ingest would (foreign keys off). */
async function verifiedCapture(
  tenantId: string,
  site: string,
  robotId: string,
  poiRef: string,
): Promise<string> {
  const id = randomUUID();
  const run = randomUUID();
  await s.superuser.query("BEGIN");
  try {
    await s.superuser.query("SET LOCAL session_replication_role = replica");
    await s.superuser.query(
      `INSERT INTO app.mission_runs (id, tenant_id, site_id, robot_id, robot_run_id, assignment_id)
       VALUES ($1, $2, $3, $4, gen_random_uuid(), gen_random_uuid())`,
      [run, tenantId, site, robotId],
    );
    await s.superuser.query(
      `INSERT INTO app.captures (id, tenant_id, run_id, robot_id, file_id, poi_ref, slot, output, assignment_id,
         descriptor_id, descriptor_version, data_kind, content_type, captured_at, size, sha256, state, verified_at,
         object_key, manifest_id, correlation_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'thermal', 'radiometric_frame', gen_random_uuid(), 'optris.pi-thermal',
         '1.0', 'thermal_image', 'application/octet-stream', clock_timestamp(), 1, '\\x${"00".repeat(32)}',
         'verified', clock_timestamp(), 'k', gen_random_uuid(), 'c')`,
      [id, tenantId, run, robotId, `capture-${id.slice(0, 8)}`, poiRef],
    );
    await s.superuser.query("COMMIT");
  } catch (err) {
    await s.superuser.query("ROLLBACK");
    throw err;
  }
  return id;
}

describe("linking captures to POIs (CUJ 4)", () => {
  it("the worker's sweep links a capture at a given node, and says why another has no POI", async () => {
    const t = await tenant(s);
    const { site, mapId, draft } = await opened(t);
    const pumpId = randomUUID();
    await save(t, site, draft, { ...draft.document, pois: [pump(pumpId)] });
    const n = await publish(t, site, mapId);
    const { robotId } = await s.db.tx(
      { tenantId: t.tenantId, requestId: `test-${randomUUID()}`, actor: { kind: "system" } },
      (q) => seedRobot(q, t.tenantId, site, t.personId, `Q 03/${randomUUID().slice(0, 4)}`),
      SEED,
    );
    // The version is given to the robot before it captures.
    const given = await fetch(`${BASE}/v1/sites/${site}/map-versions/${n}/handovers`, {
      method: "POST",
      headers: {
        cookie: `__Host-hf_session=${t.cookie}`,
        "x-hf-context": `tenant:${t.tenantId}`,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ robotId }),
    });
    expect(given.status).toBe(200);
    const graph = await s.superuser.query<{ g: string | null }>(
      "SELECT robot_graph_id AS g FROM app.maps WHERE id = $1",
      [mapId],
    );
    const g = graph.rows[0]?.g ?? null;
    const atNode = await verifiedCapture(
      t.tenantId,
      site,
      robotId,
      g === null ? "node:6" : `node:${g}:6`,
    );
    const unnamed = await verifiedCapture(t.tenantId, site, robotId, "pyro278");
    interface Item {
      id: string;
      poi: string | null;
      linkedPoi: { id: string; name: string; method: string } | null;
      poiReason: { code: string; detail: Record<string, unknown> } | null;
    }
    // The loop runs every 60 s: wait up to 75 s for both rows.
    const started = Date.now();
    let items: Item[];
    for (;;) {
      items = (
        await call<{ items: Item[] }>(
          t,
          "GET",
          `/v1/sites/${site}/robots/${robotId}/captures?limit=10`,
        )
      ).body.items;
      if (items.every((i) => i.linkedPoi !== null || i.poiReason !== null)) break;
      if (Date.now() - started > 75_000) throw new Error("captures not linked within 75 s");
      await new Promise((r) => setTimeout(r, 2_000));
    }
    expect(items.find((i) => i.id === atNode)).toMatchObject({
      linkedPoi: { id: pumpId, name: "Pump P-101", method: "node_given" },
      poiReason: null,
    });
    expect(items.find((i) => i.id === unnamed)).toMatchObject({
      poi: "pyro278",
      linkedPoi: null,
      poiReason: { code: "no_node_named", detail: { label: "pyro278", v: n } },
    });
  }, 120_000);
});
