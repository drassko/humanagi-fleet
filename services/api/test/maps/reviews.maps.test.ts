// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people and robots, and
// the robot's edits to the handover file (a moved node, an added node); the
// cloud and graph are the real reduced fixture C (packages/shared/fixtures/maps).
/**
 * Robot reviews against the running stack (F-15a plan item 42; design
 * Technical Plan §10): a robot's changed file comes back, is compared with its
 * base and the live draft, and is accepted onto the draft or dismissed.
 */
import { randomUUID } from "node:crypto";
import type { MapDocument } from "@humanagi/shared/maps/editor";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED, seedRobot } from "../db/fixtures/synthetic/tenants.js";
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
});

afterAll(async () => {
  await s.close();
});

const cloudC = fixture("site-c/cloud.pcd");
const graphC = fixture("site-c/graph.json");

interface Draft {
  mapId: string;
  revision: number;
  fencing: number;
  document: MapDocument;
}
interface Review {
  id: string;
  baseVersion: number;
  baseSource: string;
  baseNote: string | null;
  draftRevision: number | null;
  changes: { key: string; kind: string }[];
  conflicts: { key: string; reason: string }[];
  collisions: { draftOnly: number[]; published: number[] };
  outsideWindow: number[];
  noChange: boolean;
  state: string;
}
interface PoseNode {
  id: number;
  name: string;
  neighbors: number[];
  pose: Record<string, number>;
}
type GraphFile = { graph: PoseNode[]; next_node_id: number; humanagi?: unknown } & Record<
  string,
  unknown
>;

const draftUrl = (site: string, mapId: string) => `/v1/sites/${site}/maps/${mapId}/draft`;

/** Fixture C imported and published once (version 2), a robot at the site, and the robot's file. */
async function given(t: Tenant): Promise<{
  site: string;
  mapId: string;
  robotId: string;
  file: GraphFile;
}> {
  const site = t.sites[0];
  const { result } = await importMap(t, site, cloudC, graphC);
  expect(result.state).toBe("committed");
  await gridDone(t, site, 1);
  const mapId = (await call<{ currentMapId: string }>(t, "GET", `/v1/sites/${site}/maps`)).body
    .currentMapId;
  const d = (await call<Draft>(t, "POST", draftUrl(site, mapId))).body;
  const f = await call<{ inheritable: { rule: string; id: string }[] }>(
    t,
    "GET",
    `${draftUrl(site, mapId)}/findings`,
  );
  const pub = await call<{ publishId: string }>(t, "POST", `${draftUrl(site, mapId)}/publish`, {
    fencing: d.fencing,
    revision: d.revision,
    acknowledged: f.body.inheritable.map((x) => `${x.rule}:${x.id}`),
  });
  expect(pub.status).toBe(202);
  await publishedOrFail(t, site, pub.body.publishId);
  const { robotId } = await s.db.tx(
    { tenantId: t.tenantId, requestId: `test-${randomUUID()}`, actor: { kind: "system" } },
    (q) => seedRobot(q, t.tenantId, site, t.personId, `Q 03/${randomUUID().slice(0, 4)}`),
    SEED,
  );
  const res = await fetch(`${BASE}/v1/sites/${site}/map-versions/2/handovers`, {
    method: "POST",
    headers: headersOf(t),
    body: JSON.stringify({ robotId }),
  });
  expect(res.status).toBe(200);
  return { site, mapId, robotId, file: JSON.parse(await res.text()) as GraphFile };
}

function headersOf(t: Tenant): Record<string, string> {
  return {
    cookie: `__Host-hf_session=${t.cookie}`,
    "x-hf-context": `tenant:${t.tenantId}`,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };
}

async function publishedOrFail(t: Tenant, site: string, publishId: string): Promise<void> {
  const started = Date.now();
  for (;;) {
    const res = await call<{ state: string }>(
      t,
      "GET",
      `/v1/sites/${site}/map-publishes/${publishId}`,
    );
    if (res.body.state !== "queued") {
      expect(res.body.state).toBe("committed");
      return;
    }
    if (Date.now() - started > 60_000) throw new Error(`publish ${publishId} still queued`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** The robot's edits: node 5 moved 0.5 m, and a node of its own window joined to node 5. */
function robotEdits(file: GraphFile): GraphFile {
  const added = file.next_node_id;
  const graph = file.graph.map((n) =>
    n.id === 5
      ? { ...n, neighbors: [...n.neighbors, added], pose: { ...n.pose, x: (n.pose.x ?? 0) + 0.5 } }
      : n,
  );
  const five = file.graph.find((n) => n.id === 5);
  graph.push({
    id: added,
    name: "",
    neighbors: [5],
    pose: { ...(five?.pose ?? {}), y: (five?.pose.y ?? 0) + 1 },
  });
  return { ...file, graph, next_node_id: added + 1 };
}

const body = (robotId: string, file: GraphFile, extra: Record<string, unknown> = {}) => ({
  robotId,
  graph: {
    fileName: "robot.json",
    fileBase64: Buffer.from(JSON.stringify(file, null, 4)).toString("base64"),
  },
  ...extra,
});

async function review(t: Tenant, site: string, robotId: string, file: GraphFile): Promise<Review> {
  const created = await call<{ id: string }>(
    t,
    "POST",
    `/v1/sites/${site}/robot-reviews`,
    body(robotId, file),
  );
  expect(created.status).toBe(201);
  return (await call<Review>(t, "GET", `/v1/sites/${site}/robot-reviews/${created.body.id}`)).body;
}

describe("robot reviews (CUJ 4)", () => {
  it("compares a stamped file with its base and accepts its changes onto the draft", async () => {
    const t = await tenant(s);
    const { site, mapId, robotId, file } = await given(t);
    const r = await review(t, site, robotId, robotEdits(file));
    const added = file.next_node_id;
    expect(r).toMatchObject({
      baseVersion: 2,
      baseSource: "stamp",
      baseNote: null,
      state: "proposed",
    });
    expect(r.changes.map((c) => `${c.key}:${c.kind}`)).toEqual(
      expect.arrayContaining(["node:5:moved", `node:${added}:added`, `edge:5-${added}:added`]),
    );
    expect(r.outsideWindow).toEqual([]);
    expect(r.collisions).toEqual({ draftOnly: [], published: [] });

    const accepted = await call<{ draftRevision: number; renumbered: Record<string, number> }>(
      t,
      "POST",
      `/v1/sites/${site}/robot-reviews/${r.id}/accept`,
      { draftRevision: r.draftRevision, accept: r.changes.map((c) => c.key), choices: {} },
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body.renumbered).toEqual({});
    const d = (await call<Draft>(t, "GET", draftUrl(site, mapId))).body;
    expect(d.revision).toBe(accepted.body.draftRevision);
    const five = file.graph.find((n) => n.id === 5);
    expect(d.document.nodes.find((n) => n.id === 5)?.x).toBeCloseTo((five?.pose.x ?? 0) + 0.5, 5);
    expect(d.document.nodes.some((n) => n.id === added)).toBe(true);
    expect(d.document.edges).toContainEqual(expect.objectContaining({ a: 5, b: added }));

    const handovers = await call<{
      items: { kind: string; versionNumber: number; windowStart: number }[];
    }>(t, "GET", `/v1/sites/${site}/robots/${robotId}/handovers`);
    expect(handovers.body.items[0]).toMatchObject({
      kind: "review_accepted",
      versionNumber: 2,
      windowStart: added,
    });
    const after = (await call<Review>(t, "GET", `/v1/sites/${site}/robot-reviews/${r.id}`)).body;
    expect(after.state).toBe("accepted");
  });

  it("refuses an accept against a draft changed since the review was read (review-outdated)", async () => {
    const t = await tenant(s);
    const { site, mapId, robotId, file } = await given(t);
    const r = await review(t, site, robotId, robotEdits(file));
    const d = (await call<Draft>(t, "POST", draftUrl(site, mapId))).body;
    const saved = await call(t, "PUT", draftUrl(site, mapId), {
      revision: d.revision,
      fencing: d.fencing,
      document: { ...d.document, settings: { assumedRobotSpeedMps: 0.4 } },
    });
    expect(saved.status).toBe(200);
    const stale = await call<{ type: string }>(
      t,
      "POST",
      `/v1/sites/${site}/robot-reviews/${r.id}/accept`,
      { draftRevision: r.draftRevision, accept: r.changes.map((c) => c.key), choices: {} },
    );
    expect(stale.status).toBe(409);
    expect(stale.body.type).toBe("urn:humanagi:problem:review-outdated");
  });

  it("renumbers a draft-only node the robot's file collides with", async () => {
    const t = await tenant(s);
    const { site, mapId, robotId, file } = await given(t);
    const d = (await call<Draft>(t, "POST", draftUrl(site, mapId))).body;
    const first = (
      await call<{ first: number }>(t, "POST", `${draftUrl(site, mapId)}/ids`, {
        fencing: d.fencing,
        count: 1,
      })
    ).body.first;
    const template = d.document.nodes.find((n) => n.id === 5);
    if (template === undefined) throw new Error("fixture C has node 5");
    const saved = await call<{ revision: number }>(t, "PUT", draftUrl(site, mapId), {
      revision: d.revision,
      fencing: d.fencing,
      document: {
        ...d.document,
        nodes: [...d.document.nodes, { ...template, id: first, y: template.y + 2 }],
      },
    });
    expect(saved.status).toBe(200);
    // The robot adds the same id outside its window (it was given an older file, say).
    const edited = robotEdits({ ...file, next_node_id: first });
    const r = await review(t, site, robotId, edited);
    expect(r.collisions).toEqual({ draftOnly: [first], published: [] });
    expect(r.outsideWindow).toEqual([first]);
    const accepted = await call<{ renumbered: Record<string, number> }>(
      t,
      "POST",
      `/v1/sites/${site}/robot-reviews/${r.id}/accept`,
      { draftRevision: r.draftRevision, accept: r.changes.map((c) => c.key), choices: {} },
    );
    expect(accepted.status).toBe(200);
    const moved = accepted.body.renumbered[String(first)];
    expect(moved).toBeGreaterThan(first);
    const after = (await call<Draft>(t, "GET", draftUrl(site, mapId))).body;
    expect(after.document.nodes.find((n) => n.id === moved)?.y).toBeCloseTo(template.y + 2, 5);
    // The counter is past every id the draft now holds (drift L6).
    const counter = await s.superuser.query<{ next_node_id: number }>(
      "SELECT next_node_id FROM app.maps WHERE id = $1",
      [mapId],
    );
    expect(counter.rows[0]?.next_node_id).toBeGreaterThan(
      Math.max(...after.document.nodes.map((n) => n.id)),
    );
    expect(after.document.edges).toContainEqual(expect.objectContaining({ a: 5, b: first }));
  });

  it("dismisses a file with no change in one click, confirming the robot holds its base", async () => {
    const t = await tenant(s);
    const { site, robotId, file } = await given(t);
    const r = await review(t, site, robotId, file);
    expect(r.noChange).toBe(true);
    expect(r.changes).toEqual([]);
    const dismissed = await call(t, "POST", `/v1/sites/${site}/robot-reviews/${r.id}/dismiss`);
    expect(dismissed.body).toEqual({ state: "dismissed", noChange: true });
    const handovers = await call<{ items: { kind: string }[] }>(
      t,
      "GET",
      `/v1/sites/${site}/robots/${robotId}/handovers`,
    );
    expect(handovers.body.items.map((h) => h.kind)).toEqual(["review_accepted", "export"]);
  });

  it("supersedes an open review, and refuses a foreign stamp, an unstamped file without a base, and a robot of another site", async () => {
    const t = await tenant(s);
    const { site, robotId, file } = await given(t);
    const older = await review(t, site, robotId, robotEdits(file));
    await review(t, site, robotId, file);
    expect(
      (await call<Review>(t, "GET", `/v1/sites/${site}/robot-reviews/${older.id}`)).body.state,
    ).toBe("superseded");

    const foreign = await call<{ reasons: { code: string }[] }>(
      t,
      "POST",
      `/v1/sites/${site}/robot-reviews`,
      body(robotId, { ...file, humanagi: { map_id: randomUUID(), version_id: randomUUID() } }),
    );
    expect(foreign.status).toBe(422);
    expect(foreign.body.reasons[0]?.code).toBe("foreign_stamp");

    const { robotId: fresh } = await s.db.tx(
      { tenantId: t.tenantId, requestId: `test-${randomUUID()}`, actor: { kind: "system" } },
      (q) => seedRobot(q, t.tenantId, site, t.personId, `Q 04/${randomUUID().slice(0, 4)}`),
      SEED,
    );
    const unstamped: GraphFile = { ...file };
    delete unstamped.humanagi;
    const noBase = await call<{ reasons: { code: string }[] }>(
      t,
      "POST",
      `/v1/sites/${site}/robot-reviews`,
      body(fresh, unstamped),
    );
    expect(noBase.status).toBe(422);
    expect(noBase.body.reasons[0]?.code).toBe("base_required");
    const chosen = await call<{ id: string }>(
      t,
      "POST",
      `/v1/sites/${site}/robot-reviews`,
      body(fresh, unstamped, { baseVersion: 1 }),
    );
    expect(chosen.status).toBe(201);

    const elsewhere = await call<{ reasons: { code: string }[] }>(
      t,
      "POST",
      `/v1/sites/${t.sites[1]}/robot-reviews`,
      body(robotId, file),
    );
    expect(elsewhere.status).toBe(422);
    expect(elsewhere.body.reasons[0]?.code).toBe("robot_not_at_site");
  });
  it("falls back to the robot's handover without a stamp, blocks a published collision, and hides the review from another tenant", async () => {
    const t = await tenant(s);
    const { site, mapId, robotId, file } = await given(t);
    const unstamped: GraphFile = { ...file };
    delete unstamped.humanagi;
    const fallback = await review(t, site, robotId, unstamped);
    expect(fallback).toMatchObject({ baseSource: "handover", baseVersion: 2, noChange: true });

    // Version 3 publishes a node the robot then creates too, from its version-2 file.
    const d = (await call<Draft>(t, "POST", draftUrl(site, mapId))).body;
    const first = (
      await call<{ first: number }>(t, "POST", `${draftUrl(site, mapId)}/ids`, {
        fencing: d.fencing,
        count: 1,
      })
    ).body.first;
    const template = d.document.nodes.find((n) => n.id === 5);
    if (template === undefined) throw new Error("fixture C has node 5");
    const five = d.document.edges.find((e) => e.a === 5 || e.b === 5);
    const saved = await call(t, "PUT", draftUrl(site, mapId), {
      revision: d.revision,
      fencing: d.fencing,
      document: {
        ...d.document,
        nodes: [...d.document.nodes, { ...template, id: first, y: template.y + 0.5 }],
        edges: [...d.document.edges, { ...five, a: 5, b: first }],
      },
    });
    expect(saved.status).toBe(200);
    const after = (await call<Draft>(t, "GET", draftUrl(site, mapId))).body;
    const f = await call<{ inheritable: { rule: string; id: string }[] }>(
      t,
      "GET",
      `${draftUrl(site, mapId)}/findings`,
    );
    const pub = await call<{ publishId: string }>(t, "POST", `${draftUrl(site, mapId)}/publish`, {
      fencing: after.fencing,
      revision: after.revision,
      acknowledged: f.body.inheritable.map((x) => `${x.rule}:${x.id}`),
    });
    expect(pub.status).toBe(202);
    await publishedOrFail(t, site, pub.body.publishId);

    const r = await review(t, site, robotId, robotEdits({ ...file, next_node_id: first }));
    expect(r.collisions.published).toEqual([first]);
    const blocked = await call<{ type: string; reasons: { code: string }[] }>(
      t,
      "POST",
      `/v1/sites/${site}/robot-reviews/${r.id}/accept`,
      { draftRevision: r.draftRevision, accept: r.changes.map((c) => c.key), choices: {} },
    );
    expect(blocked.status).toBe(422);
    expect(blocked.body.reasons[0]?.code).toBe("published_collision");

    const other = await tenant(s);
    const hidden = await call(other, "GET", `/v1/sites/${other.sites[0]}/robot-reviews/${r.id}`);
    expect(hidden.status).toBe(404);
  });
});
