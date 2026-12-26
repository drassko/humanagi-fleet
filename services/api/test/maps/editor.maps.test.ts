// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people, robots, zones,
// docks and notes; the clouds and graphs are the real reduced fixtures A and C
// (packages/shared/fixtures/maps), and the zones come from
// packages/shared/fixtures/synthetic/maps/f15a-*-zones.json (F15a-D22).
/**
 * The map editor against the running stack (F-15a plan item 28; design
 * Technical Plan §3, §5, §8, §9, §12): the console's calls through Nginx, the
 * worker's map.publish job, and the handover file.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DocZone, MapDocument } from "@humanagi/shared/maps/editor";
import { pointInPolygon, segmentIntersects, selfIntersects } from "@humanagi/shared/maps/editor";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED, seedRobot } from "../db/fixtures/synthetic/tenants.js";
import {
  BASE,
  call,
  download,
  ended,
  fixture,
  gridDone,
  importBody,
  importMap,
  stack,
  tenant,
  upload,
  viewerOf,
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

const cloudA = fixture("site-a/cloud.pcd");
const graphA = fixture("site-a/graph.json");
const cloudC = fixture("site-c/cloud.pcd");
const graphC = fixture("site-c/graph.json");

const LAYERS = fileURLToPath(
  new URL("../../../../packages/shared/fixtures/synthetic/maps/", import.meta.url),
);
const layers = (site: "site-a" | "site-c") =>
  JSON.parse(readFileSync(`${LAYERS}f15a-${site}-zones.json`, "utf8")) as {
    docks: number[];
    zones: DocZone[];
  };

interface Draft {
  mapId: string;
  baseVersion: number;
  revision: number;
  fencing: number;
  state: string;
  holder: { personId: string } | null;
  document: MapDocument;
}
interface Findings {
  blocking: { rule: string; id: string }[];
  inheritable: { rule: string; id: string }[];
  warnings: { rule: string; id: string }[];
}

/** Imports a fixture at a site and waits for its grid (with the ground index); returns the Map. */
async function mapSite(t: Tenant, site: string, cloud: Buffer, graph: Buffer): Promise<string> {
  const { result } = await importMap(t, site, cloud, graph);
  expect(result.state).toBe("committed");
  await gridDone(t, site, result.versionNumber ?? 1);
  const maps = await call<{ currentMapId: string }>(t, "GET", `/v1/sites/${site}/maps`);
  return maps.body.currentMapId;
}

const draftUrl = (site: string, mapId: string) => `/v1/sites/${site}/maps/${mapId}/draft`;

async function open(t: Tenant, site: string, mapId: string): Promise<Draft> {
  const res = await call<Draft>(t, "POST", draftUrl(site, mapId));
  expect([200, 201]).toContain(res.status);
  return res.body;
}

async function save(t: Tenant, site: string, d: Draft, document: MapDocument) {
  return call<{ revision: number }>(t, "PUT", draftUrl(site, d.mapId), {
    revision: d.revision,
    fencing: d.fencing,
    document,
  });
}

async function findings(t: Tenant, site: string, mapId: string): Promise<Findings> {
  return (await call<Findings>(t, "GET", `${draftUrl(site, mapId)}/findings`)).body;
}

const identity = (f: { rule: string; id: string }) => `${f.rule}:${f.id}`;

/** Publishes the draft, acknowledging every inherited finding, and waits for the outcome. */
async function publish(
  t: Tenant,
  site: string,
  mapId: string,
  extra: { oldZoneIds?: string[]; note?: string } = {},
) {
  const d = (await call<Draft>(t, "GET", draftUrl(site, mapId))).body;
  const f = await findings(t, site, mapId);
  const res = await call<{ publishId: string }>(t, "POST", `${draftUrl(site, mapId)}/publish`, {
    fencing: d.fencing,
    revision: d.revision,
    acknowledged: f.inheritable.map(identity),
    ...extra,
  });
  if (res.status !== 202) return { status: res.status, body: res.body, result: null };
  return {
    status: res.status,
    body: res.body,
    result: await published(t, site, res.body.publishId),
  };
}

async function published(t: Tenant, site: string, publishId: string) {
  const started = Date.now();
  for (;;) {
    const res = await call<{
      state: string;
      versionNumber: number | null;
      failureReason: string | null;
    }>(t, "GET", `/v1/sites/${site}/map-publishes/${publishId}`);
    if (res.body.state !== "queued") return res.body;
    if (Date.now() - started > 60_000) throw new Error(`publish ${publishId} still queued`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function robotAt(t: Tenant, site: string): Promise<string> {
  const { robotId } = await s.db.tx(
    { tenantId: t.tenantId, requestId: `test-${randomUUID()}`, actor: { kind: "system" } },
    (q) => seedRobot(q, t.tenantId, site, t.personId, `Q 03/${randomUUID().slice(0, 4)}`),
    SEED,
  );
  return robotId;
}

async function handover(t: Tenant, site: string, number: number, robotId: string) {
  const res = await fetch(`${BASE}/v1/sites/${site}/map-versions/${number}/handovers`, {
    method: "POST",
    headers: {
      cookie: `__Host-hf_session=${t.cookie}`,
      "x-hf-context": `tenant:${t.tenantId}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify({ robotId }),
  });
  const text = await res.text();
  return {
    status: res.status,
    disposition: res.headers.get("content-disposition"),
    body: JSON.parse(text) as Record<string, unknown>,
  };
}

async function reserve(t: Tenant, site: string, d: Draft, count: number) {
  return (
    await call<{ first: number }>(t, "POST", `${draftUrl(site, d.mapId)}/ids`, {
      fencing: d.fencing,
      count,
    })
  ).body.first;
}

describe("drafting, publishing and handing over (CUJ 1)", () => {
  it("opens, saves a zone and a dock, publishes, and gives the robot its own window and the stamp", async () => {
    const t = await tenant(s);
    const site = t.sites[0];
    const mapId = await mapSite(t, site, cloudC, graphC);
    const opened = await call<Draft>(t, "POST", draftUrl(site, mapId));
    expect(opened.status).toBe(201);
    expect(opened.body.holder?.personId).toBe(t.personId);
    const l = layers("site-c");
    const doc: MapDocument = {
      ...opened.body.document,
      zones: [l.zones[0] as DocZone],
      nodes: opened.body.document.nodes.map((n) => (n.id === 4 ? { ...n, dock: true } : n)),
    };
    const saved = await save(t, site, opened.body, doc);
    expect(saved).toMatchObject({ status: 200, body: { revision: opened.body.revision + 1 } });

    const out = await publish(t, site, mapId, { note: "Slowed corridor 2–3" });
    expect(out.status).toBe(202);
    expect(out.result).toMatchObject({ state: "committed", versionNumber: 2, failureReason: null });

    const v2 = await call<{ origin: string; settings: unknown }>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/2`,
    );
    expect(v2.body).toMatchObject({ origin: "published", settings: { assumedRobotSpeedMps: 0.5 } });
    const zones = await call<{ items: DocZone[] }>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/2/zones`,
    );
    expect(zones.body.items.map((z) => z.id)).toEqual([l.zones[0]?.id]);
    const graph = await call<{ nodes: { id: number; dock: boolean }[] }>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/2/graph`,
    );
    expect(graph.body.nodes.find((n) => n.id === 4)?.dock).toBe(true);
    const compared = await call<{ changes: { key: string; kind: string }[] }>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/1/compare/2`,
    );
    expect(compared.body.changes.map((c) => `${c.key}:${c.kind}`)).toEqual(
      expect.arrayContaining([`zone:${l.zones[0]?.id}:added`, "node:4:changed"]),
    );

    const robotId = await robotAt(t, site);
    const given = await handover(t, site, 2, robotId);
    expect(given.status).toBe(200);
    expect(given.disposition).toMatch(/^attachment; filename="map-v2-Q-03-.{4}\.json"$/);
    const versionId = (
      await s.superuser.query<{ id: string }>(
        "SELECT id FROM app.map_versions WHERE map_id = $1 AND number = 2",
        [mapId],
      )
    ).rows[0]?.id;
    expect(given.body.humanagi).toEqual({ map_id: mapId, version_id: versionId });
    expect(given.body.edge_settings).toContainEqual({ nodes: [2, 3], speed: 0.3 });
    const window = (
      await s.superuser.query<{ window_start: number }>(
        "SELECT window_start FROM app.map_handovers WHERE robot_id = $1",
        [robotId],
      )
    ).rows[0]?.window_start;
    expect(given.body.next_node_id).toBe(window);
    // The stored file and the handover file differ only in next_node_id.
    const link = await call<{ url: string }>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/2/export/graph`,
    );
    const stored = JSON.parse((await download(link.body.url)).bytes.toString("utf8")) as Record<
      string,
      unknown
    >;
    expect({ ...stored, next_node_id: 0 }).toEqual({ ...given.body, next_node_id: 0 });
    expect(stored.next_node_id).not.toBe(given.body.next_node_id);

    // A save may not take an id inside the robot's window.
    const d = await open(t, site, mapId);
    const intruder = {
      ...d.document.nodes[1]!,
      id: window ?? 0,
      x: 1,
      zSource: "ground_index" as const,
    };
    const inside = await save(t, site, d, {
      ...d.document,
      nodes: [...d.document.nodes, intruder],
    });
    expect(inside.status).toBe(400);
    const latest = await call<{ items: { robotId: string; versionNumber: number }[] }>(
      t,
      "GET",
      `/v1/sites/${site}/handovers/latest`,
    );
    expect(latest.body.items).toEqual([expect.objectContaining({ robotId, versionNumber: 2 })]);
  });

  it("refuses a handover of an imported version (not_published)", async () => {
    const t = await tenant(s);
    const site = t.sites[0];
    await mapSite(t, site, cloudC, graphC);
    const given = await handover(t, site, 1, await robotAt(t, site));
    expect(given.status).toBe(422);
    expect(given.body).toMatchObject({ reasons: [{ code: "not_published" }] });
  });
});

describe("the ratchet on site A (CUJ 3)", () => {
  it("inherits the imported islands once acknowledged, and blocks a new one", async () => {
    const t = await tenant(s);
    const site = t.sites[1];
    const mapId = await mapSite(t, site, cloudA, graphA);
    const d = await open(t, site, mapId);
    const f = await findings(t, site, mapId);
    expect(f.blocking).toEqual([]);
    expect(f.inheritable.filter((x) => x.rule === "island").length).toBeGreaterThan(1);

    const unacknowledged = await call(t, "POST", `${draftUrl(site, mapId)}/publish`, {
      fencing: d.fencing,
      revision: d.revision,
      acknowledged: [],
    });
    expect(unacknowledged.status).toBe(422);
    expect(unacknowledged.body).toMatchObject({ type: "urn:humanagi:problem:findings-block" });
    expect((await publish(t, site, mapId)).result).toMatchObject({ state: "committed" });

    // A new island blocks, acknowledged or not.
    const next = await open(t, site, mapId);
    const id = await reserve(t, site, next, 50);
    const lonely = {
      ...next.document.nodes[0]!,
      id,
      name: null,
      x: -20,
      y: 30,
      z: next.document.nodes[0]!.z,
    };
    expect(
      (await save(t, site, next, { ...next.document, nodes: [...next.document.nodes, lonely] }))
        .status,
    ).toBe(200);
    const blocked = await publish(t, site, mapId);
    expect(blocked.status).toBe(422);
    expect((await findings(t, site, mapId)).blocking.map(identity)).toContain(`island:node:${id}`);
  });
});

describe("the draft's lease and revision (design §3)", () => {
  it("refuses the old holder after a take-over, a lapsed lease, a save while publishing, and reuses no discarded id", async () => {
    const t = await tenant(s);
    const site = t.sites[0];
    const mapId = await mapSite(t, site, cloudC, graphC);
    const d = await open(t, site, mapId);

    const taken = await call<{ fencing: number }>(t, "POST", `${draftUrl(site, mapId)}/takeover`);
    expect(taken.status).toBe(200);
    expect(taken.body.fencing).toBe(d.fencing + 1);
    const old = await save(t, site, d, d.document);
    expect(old).toMatchObject({
      status: 409,
      body: { type: "urn:humanagi:problem:draft-taken-over" },
    });

    const now = (await call<Draft>(t, "GET", draftUrl(site, mapId))).body;
    const stale = await save(t, site, { ...now, revision: now.revision + 7 }, now.document);
    expect(stale.body).toMatchObject({ type: "urn:humanagi:problem:draft-revision-stale" });

    await s.superuser.query(
      "UPDATE app.map_drafts SET lease_expires_at = now() - interval '1 second' WHERE map_id = $1",
      [mapId],
    );
    const lapsed = await save(t, site, now, now.document);
    expect(lapsed.body).toMatchObject({ type: "urn:humanagi:problem:lease-required" });
    const retaken = await open(t, site, mapId);
    expect(retaken.holder?.personId).toBe(t.personId);
    expect(retaken.fencing).toBe(now.fencing + 1);

    await s.superuser.query("UPDATE app.map_drafts SET state = 'publishing' WHERE map_id = $1", [
      mapId,
    ]);
    const busy = await save(t, site, retaken, retaken.document);
    expect(busy.body).toMatchObject({ type: "urn:humanagi:problem:draft-publishing" });
    await s.superuser.query("UPDATE app.map_drafts SET state = 'editing' WHERE map_id = $1", [
      mapId,
    ]);

    const first = await reserve(t, site, retaken, 50);
    const discarded = await call<Draft>(t, "DELETE", draftUrl(site, mapId), {
      fencing: retaken.fencing,
    });
    expect(discarded.status).toBe(200);
    expect(discarded.body.revision).toBeGreaterThan(retaken.revision);
    expect(await reserve(t, site, discarded.body, 50)).toBeGreaterThanOrEqual(first + 50);
  });

  it("refuses to open a draft from a version whose unknown keys aren't stored yet (draft-not-ready)", async () => {
    const t = await tenant(s);
    const site = t.sites[0];
    const mapId = await mapSite(t, site, cloudC, graphC);
    // As the backfill job finds versions from before the migration: no extras row.
    await s.superuser.query("BEGIN");
    await s.superuser.query("SET LOCAL session_replication_role = replica");
    await s.superuser.query(
      `DELETE FROM app.map_version_extras x USING app.map_versions v
       WHERE x.version_id = v.id AND v.map_id = $1`,
      [mapId],
    );
    await s.superuser.query("COMMIT");
    const res = await call(t, "POST", draftUrl(site, mapId));
    expect(res).toMatchObject({
      status: 409,
      body: { type: "urn:humanagi:problem:draft-not-ready" },
    });
  });

  it("opens once when two opens race (a page opened twice at once)", async () => {
    const t = await tenant(s);
    const site = t.sites[0];
    const mapId = await mapSite(t, site, cloudC, graphC);
    const both = await Promise.all([
      call<Draft>(t, "POST", draftUrl(site, mapId)),
      call<Draft>(t, "POST", draftUrl(site, mapId)),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    const opened = await s.superuser.query(
      "SELECT count(*)::int AS n FROM app.audit_events WHERE action = 'maps.draft.opened' AND target_id = $1",
      [mapId],
    );
    expect(opened.rows).toEqual([{ n: 1 }]);
  });

  it("hides the draft from a viewer and from another tenant", async () => {
    const t = await tenant(s);
    const site = t.sites[0];
    const mapId = await mapSite(t, site, cloudC, graphC);
    await open(t, site, mapId);
    const viewer = await viewerOf(s, t);
    expect((await call(viewer, "GET", draftUrl(site, mapId))).status).toBe(403);
    expect((await call(viewer, "POST", draftUrl(site, mapId))).status).toBe(403);
    expect((await call(viewer, "GET", `/v1/sites/${site}/map-versions/1/zones`)).status).toBe(200);
    const other = await tenant(s);
    expect((await call(other, "GET", draftUrl(other.sites[0], mapId))).status).toBe(404);
    expect((await call(other, "POST", draftUrl(other.sites[0], mapId))).status).toBe(404);
  });
});

describe("a re-map (CUJ 5, design §12)", () => {
  it("needs the confirmed counts, then a publish acknowledging the old zones before any handover", async () => {
    const t = await tenant(s);
    const site = t.sites[0];
    const oldMap = await mapSite(t, site, cloudC, graphC);
    const d = await open(t, site, oldMap);
    const zone = layers("site-c").zones[0] as DocZone;
    await save(t, site, d, { ...d.document, zones: [zone] });
    expect((await publish(t, site, oldMap)).result).toMatchObject({ state: "committed" });

    const unconfirmed = await call<{ reasons: { code: string }[] }>(
      t,
      "POST",
      `/v1/sites/${site}/map-imports`,
      importBody(cloudA, graphA),
    );
    expect(unconfirmed.status).toBe(422);
    expect(unconfirmed.body.reasons.map((r) => r.code)).toEqual(["remap_unconfirmed"]);

    const created = await call<{
      importId: string;
      upload: { url: string; headers: Record<string, string> };
    }>(t, "POST", `/v1/sites/${site}/map-imports`, {
      ...importBody(cloudA, graphA),
      remapConfirmed: { mapId: oldMap, zones: 1, docks: 0, notes: 0 },
    });
    expect(created.status).toBe(201);
    expect(await upload(created.body.upload as never, cloudA)).toBe(200);
    await call(t, "POST", `/v1/sites/${site}/map-imports/${created.body.importId}/uploaded`);
    const result = await ended(t, site, created.body.importId);
    expect(result).toMatchObject({ state: "committed", versionNumber: 3 });
    await gridDone(t, site, 3);
    const newMap = (await call<{ currentMapId: string }>(t, "GET", `/v1/sites/${site}/maps`)).body
      .currentMapId;
    expect(newMap).not.toBe(oldMap);
    expect(
      (await s.superuser.query("SELECT state FROM app.map_drafts WHERE map_id = $1", [oldMap]))
        .rows,
    ).toEqual([{ state: "closed" }]);

    const robotId = await robotAt(t, site);
    const early = await handover(t, site, 3, robotId);
    expect(early).toMatchObject({
      status: 409,
      body: { type: "urn:humanagi:problem:old-zones-unacknowledged" },
    });
    await open(t, site, newMap);
    const without = await publish(t, site, newMap);
    expect(without.status).toBe(409);
    expect(without.body).toMatchObject({ type: "urn:humanagi:problem:old-zones-unacknowledged" });
    const acknowledged = await publish(t, site, newMap, { oldZoneIds: [zone.id] });
    expect(acknowledged.result).toMatchObject({ state: "committed", versionNumber: 4 });
    expect((await handover(t, site, 4, robotId)).status).toBe(200);
  });
});

describe("the editor's geometry agrees with PostGIS (design §5)", () => {
  it("crossing, containment and self-intersection on the synthetic zones of sites A and C", async () => {
    const bow: DocZone = {
      id: randomUUID(),
      kind: "no_go",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [2, 2],
            [2, 0],
            [0, 2],
            [0, 0],
          ],
        ],
      },
      speedLimitMps: null,
      zMin: null,
      zMax: null,
      name: null,
    };
    const zones = [...layers("site-a").zones, ...layers("site-c").zones, bow];
    const graphs = [graphA, graphC].map(
      (g) =>
        JSON.parse(g.toString("utf8")) as {
          graph: { id: number; neighbors: number[]; pose: { x: number; y: number } }[];
        },
    );
    let compared = 0;
    for (const zone of zones) {
      const geo = JSON.stringify(zone.geometry);
      const simple = (
        await s.superuser.query<{ simple: boolean }>(
          `SELECT public.ST_IsSimple(CASE WHEN public.GeometryType(g) = 'POLYGON'
             THEN public.ST_ExteriorRing(g) ELSE g END) AS simple
           FROM (SELECT public.ST_SetSRID(public.ST_GeomFromGeoJSON($1), 0) AS g) x`,
          [geo],
        )
      ).rows[0]?.simple;
      expect(selfIntersects(zone.geometry), zone.id).toBe(!simple);
      for (const { graph } of graphs) {
        const byId = new Map(graph.map((n) => [n.id, n]));
        for (const n of graph) {
          for (const m of n.neighbors.filter((x) => x > n.id)) {
            const other = byId.get(m);
            if (other === undefined) continue;
            const a: [number, number] = [n.pose.x, n.pose.y];
            const b: [number, number] = [other.pose.x, other.pose.y];
            const db = (
              await s.superuser.query<{ hit: boolean }>(
                `SELECT public.ST_Intersects(public.ST_SetSRID(public.ST_GeomFromGeoJSON($1), 0),
                   public.ST_MakeLine(public.ST_MakePoint($2, $3), public.ST_MakePoint($4, $5))) AS hit`,
                [geo, a[0], a[1], b[0], b[1]],
              )
            ).rows[0]?.hit;
            expect(segmentIntersects(a, b, zone.geometry), `${zone.id} ${n.id}-${m}`).toBe(db);
            compared += 1;
          }
          if (zone.geometry.type === "Polygon") {
            const covers = (
              await s.superuser.query<{ covers: boolean }>(
                "SELECT public.ST_Covers(public.ST_SetSRID(public.ST_GeomFromGeoJSON($1), 0), public.ST_MakePoint($2, $3)) AS covers",
                [geo, n.pose.x, n.pose.y],
              )
            ).rows[0]?.covers;
            expect(
              pointInPolygon([n.pose.x, n.pose.y], zone.geometry),
              `${zone.id} node ${n.id}`,
            ).toBe(covers);
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(100);
  });
});
