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
});
const valve = (id: string): DocPoi => ({
  id,
  nodeId: 9,
  name: "Valve V-7",
  sensorPlatformType: null,
  aim: [],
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
