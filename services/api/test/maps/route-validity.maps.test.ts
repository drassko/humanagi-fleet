// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people, the POI and the map edits
// (packages/shared/fixtures/synthetic/maps/f17a-site-c-edits.json); the cloud and graph are the
// real reduced fixture C (packages/shared/fixtures/maps).
/**
 * Route validity against the running stack (F-17a plan item 11): a route published on one
 * version is checked on later versions with one synthetic edit each, computed by `api` on first
 * read from the worker's travel tables and stored once (TP §3).
 */
import { readFileSync } from "node:fs";
import type { MapDocument } from "@humanagi/shared/maps/editor";
import type { RouteValidity, StoredLeg } from "@humanagi/shared/routes";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { versionDocument } from "../../src/db/map-editor.js";
import { publishSeedVersion } from "../db/support/maps.js";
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

interface Edits {
  route: { startNode: number; endNode: number; poiNode: number; extraDock: number };
  edits: {
    edgeRemoved: { remove: [number, number] };
    oneWayReversed: { edge: [number, number]; direction: "a_to_b" | "b_to_a" };
    anchorMoved: { add: [number, number] };
    hopBlind: { edge: [number, number] };
    hopSpeed: { edge: [number, number]; speed: number };
    awayFromRoute: { edge: [number, number]; speed: number };
    poiMoved: { toNode: number };
    dockNodeRemoved: { node: number };
    dockRoleRemoved: { node: number };
  };
  viaRoute: { via: number; endLeg: number[]; edgeRemoved: { remove: [number, number] } };
}

const EDITS = JSON.parse(
  readFileSync(
    new URL(
      "../../../../packages/shared/fixtures/synthetic/maps/f17a-site-c-edits.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Edits;

let s: Stack;
let t: Tenant;
let site: string;
let base: MapDocument;
let baseNumber: number;
let routeId: string;
const poiId = crypto.randomUUID();

beforeAll(async () => {
  s = await stack();
  t = await tenant(s);
  site = t.sites[0];
  const { result } = await importMap(
    t,
    site,
    fixture("site-c/cloud.pcd"),
    fixture("site-c/graph.json"),
  );
  expect(result.state).toBe("committed");
  await gridDone(t, site, 1);
  // The base version: the POI and the extra dock the route uses.
  const n = await publish((doc) => ({
    ...doc,
    nodes: doc.nodes.map((x) => (x.id === EDITS.route.extraDock ? { ...x, dock: true } : x)),
    pois: [
      ...doc.pois,
      {
        id: poiId,
        nodeId: EDITS.route.poiNode,
        name: "Pump P-5",
        sensorPlatformType: null,
        aim: [],
        tasks: {},
      },
    ],
  }));
  baseNumber = n;
  base = await versionDoc(n);
  routeId = await publishedRoute(n);
}, 180_000);

afterAll(async () => {
  await s.close();
});

/** Publishes the next version without the worker's publish job; returns its number. */
function publish(edit: (doc: MapDocument) => MapDocument): Promise<number> {
  return publishSeedVersion(s.superuser, s.db, t.tenantId, t.personId, site, edit);
}

function versionDoc(number: number): Promise<MapDocument> {
  return s.db.tx(
    { tenantId: t.tenantId, requestId: `test-${crypto.randomUUID()}`, actor: { kind: "system" } },
    (q) => versionDocument(q, site, number),
  );
}

/** A leg once the worker has built the version's tables (409 until then). */
async function leg(number: number, from: number, to: number): Promise<StoredLeg> {
  const started = Date.now();
  for (;;) {
    const res = await call<StoredLeg & { anchors: number[] }>(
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

/** Creates a route from the start dock, through the POI, to the extra dock, and publishes r1. */
async function publishedRoute(number: number): Promise<string> {
  const created = await call<{ id: string }>(t, "POST", `/v1/sites/${site}/routes`, {
    name: "Pump round",
  });
  expect(created.status).toBe(201);
  const id = created.body.id;
  const draft = await call<{ revision: number; fencing: number }>(
    t,
    "POST",
    `/v1/sites/${site}/routes/${id}/draft`,
  );
  expect(draft.status).toBe(201);
  const { startNode, endNode, poiNode } = EDITS.route;
  const items = [await leg(number, startNode, poiNode), await leg(number, poiNode, endNode)];
  const saved = await call(t, "PUT", `/v1/sites/${site}/routes/${id}/draft`, {
    revision: draft.body.revision,
    fencing: draft.body.fencing,
    document: {
      robotModel: "GO2-W",
      startNode,
      endNode,
      stops: [{ poiId }],
      plan: null,
      legs: { versionNumber: number, items },
    },
  });
  expect(saved.status).toBe(200);
  const published = await call<{ number: number }>(
    t,
    "POST",
    `/v1/sites/${site}/routes/${id}/draft/publish`,
    { fencing: draft.body.fencing },
  );
  expect(published.status).toBe(201);
  expect(published.body.number).toBe(1);
  return id;
}

const validityUrl = (n: number) =>
  `/v1/sites/${site}/routes/${routeId}/versions/1/validity?mapVersion=${n}`;

/** The validity of r1 on version n, once the tables are built. */
async function settled(n: number): Promise<RouteValidity> {
  const started = Date.now();
  for (;;) {
    const res = await call<RouteValidity>(t, "GET", validityUrl(n));
    expect(res.status).toBe(200);
    if (res.body.state !== "evaluating") return res.body;
    if (Date.now() - started > 60_000) throw new Error(`version ${n} still evaluating`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const sameEdge = (e: { a: number; b: number }, [a, b]: [number, number]) =>
  e.a === Math.min(a, b) && e.b === Math.max(a, b);

/** Publishes `edit` of the base document and returns r1's settled validity there. */
async function check(edit: (doc: MapDocument) => MapDocument): Promise<RouteValidity> {
  return settled(await publish(() => edit(structuredClone(base))));
}

const codes = (v: RouteValidity) => v.reasons.map((r) => r.code);

describe("route validity through the stack (TP §3)", () => {
  it("answers evaluating while the tables are built, then valid for an unchanged version", async () => {
    const n = await publish(() => structuredClone(base));
    const first = await call<RouteValidity>(t, "GET", validityUrl(n));
    expect(first.body.state).toBe("evaluating");
    expect(
      (
        await s.superuser.query(
          "SELECT 1 FROM app.route_validity rv JOIN app.map_versions v ON v.id = rv.map_version_id WHERE v.site_id = $1 AND v.number = $2",
          [site, n],
        )
      ).rowCount,
    ).toBe(0);
    const v = await settled(n);
    expect(v).toMatchObject({ state: "valid", reasons: [], notes: [] });
    // Later reads answer the stored row, not a new computation: the same check time, one row.
    const second = await call<RouteValidity>(t, "GET", validityUrl(n));
    const third = await call<RouteValidity>(t, "GET", validityUrl(n));
    expect(second.body.checkedAt).not.toBeNull();
    expect(third.body.checkedAt).toBe(second.body.checkedAt);
    const rows = await s.superuser.query(
      "SELECT 1 FROM app.route_validity rv JOIN app.map_versions v ON v.id = rv.map_version_id WHERE v.site_id = $1 AND v.number = $2",
      [site, n],
    );
    expect(rows.rowCount).toBe(1);
  });

  it("keeps an edit away from the route valid, with the time unchanged and no note", async () => {
    const { edge, speed } = EDITS.edits.awayFromRoute;
    const before = await settled(baseNumber);
    const v = await check((doc) => ({
      ...doc,
      edges: doc.edges.map((e) => (sameEdge(e, edge) ? { ...e, speed } : e)),
    }));
    expect(v.state).toBe("valid");
    expect(v.notes).toEqual([]);
    expect(v.timeS).toBe(before.timeS);
  });

  it("needs a re-plan when an edge on a leg is removed, or a one-way edge reversed", async () => {
    const removed = await check((doc) => ({
      ...doc,
      edges: doc.edges.filter((e) => !sameEdge(e, EDITS.edits.edgeRemoved.remove)),
    }));
    expect(removed.state).toBe("needs_replan");
    expect(codes(removed)).toContain("hop_missing");
    const { edge, direction } = EDITS.edits.oneWayReversed;
    const reversed = await check((doc) => ({
      ...doc,
      edges: doc.edges.map((e) => (sameEdge(e, edge) ? { ...e, direction } : e)),
    }));
    expect(reversed.state).toBe("needs_replan");
    expect(codes(reversed)).toContain("hop_missing");
  });

  it("needs a re-plan when an edge added off the path moves an anchor", async () => {
    const [a, b] = EDITS.edits.anchorMoved.add;
    const v = await check((doc) => ({
      ...doc,
      edges: [
        ...doc.edges,
        {
          a: Math.min(a, b),
          b: Math.max(a, b),
          speed: null,
          blind: false,
          direction: "both",
          costFactor: null,
        },
      ],
    }));
    expect(v.state).toBe("needs_replan");
    expect(codes(v)).toEqual(["leg_changed"]);
  });

  it("needs a re-plan for a newly blind hop, and stays valid with a note for a speed change", async () => {
    const blind = await check((doc) => ({
      ...doc,
      edges: doc.edges.map((e) =>
        sameEdge(e, EDITS.edits.hopBlind.edge) ? { ...e, blind: true } : e,
      ),
    }));
    expect(blind.state).toBe("needs_replan");
    expect(codes(blind)).toContain("hop_blind_changed");
    const { edge, speed } = EDITS.edits.hopSpeed;
    const slower = await check((doc) => ({
      ...doc,
      edges: doc.edges.map((e) => (sameEdge(e, edge) ? { ...e, speed } : e)),
    }));
    expect(slower.state).toBe("valid");
    expect(slower.notes[0]?.code).toBe("speed_changed");
    expect(slower.notes[0]?.timeAfter).toBeGreaterThan(slower.notes[0]?.timeBefore ?? Infinity);
  });

  it("needs a re-plan when the POI is removed or moved", async () => {
    const removed = await check((doc) => ({
      ...doc,
      pois: doc.pois.filter((p) => p.id !== poiId),
    }));
    expect(codes(removed)).toContain("poi_missing");
    const moved = await check((doc) => ({
      ...doc,
      pois: doc.pois.map((p) =>
        p.id === poiId ? { ...p, nodeId: EDITS.edits.poiMoved.toNode } : p,
      ),
    }));
    expect(codes(moved)).toContain("poi_moved");
  });

  it("needs a re-plan when the end dock is removed or stops being a dock", async () => {
    const dock = EDITS.edits.dockNodeRemoved.node;
    const removed = await check((doc) => ({
      ...doc,
      nodes: doc.nodes.filter((x) => x.id !== dock),
      edges: doc.edges.filter((e) => e.a !== dock && e.b !== dock),
    }));
    expect(codes(removed)).toContain("stop_missing");
    const role = await check((doc) => ({
      ...doc,
      nodes: doc.nodes.map((x) =>
        x.id === EDITS.edits.dockRoleRemoved.node ? { ...x, dock: false } : x,
      ),
    }));
    expect(codes(role)).toContain("dock_not_dock");
  });

  it("stores no answer while the tables are unavailable", async () => {
    for (const status of ["too_large", "failed"] as const) {
      const n = await publish(() => structuredClone(base));
      await s.superuser.query(
        `INSERT INTO app.route_travel_tables (tenant_id, version_id, engine_version, status, node_count, error_code)
         SELECT $1, id, 1, $4, 38, $5 FROM app.map_versions WHERE site_id = $2 AND number = $3`,
        [t.tenantId, site, n, status, status === "failed" ? "test" : null],
      );
      const v = await call<RouteValidity>(t, "GET", validityUrl(n));
      expect(v.body.state).toBe("tables_unavailable");
      const rows = await s.superuser.query(
        "SELECT 1 FROM app.route_validity rv JOIN app.map_versions v ON v.id = rv.map_version_id WHERE v.site_id = $1 AND v.number = $2",
        [site, n],
      );
      expect(rows.rowCount).toBe(0);
    }
  });

  it("keys a stored answer by engine version, audits a flag as the system and publishes it", async () => {
    // A row of another engine version is never read as this engine's answer.
    const n = await publish(() => structuredClone(base));
    await s.superuser.query(
      `INSERT INTO app.route_validity (tenant_id, route_version_id, map_version_id, engine_version, state, reasons, notes, time_s)
       SELECT $1, rv.id, v.id, 2, 'needs_replan', '[{"code":"leg_changed"}]', '[]', 0
       FROM app.route_versions rv, app.map_versions v
       WHERE rv.route_id = $2 AND rv.number = 1 AND v.site_id = $3 AND v.number = $4`,
      [t.tenantId, routeId, site, n],
    );
    expect((await settled(n)).state).toBe("valid");

    const notices: Record<string, unknown>[] = [];
    await s.superuser.query("LISTEN hf_live_site");
    s.superuser.on("notification", (x) => {
      if (x.payload !== undefined) notices.push(JSON.parse(x.payload) as Record<string, unknown>);
    });
    const flagged = await check((doc) => ({
      ...doc,
      edges: doc.edges.map((e) =>
        sameEdge(e, EDITS.edits.hopBlind.edge) ? { ...e, blind: true } : e,
      ),
    }));
    expect(flagged.state).toBe("needs_replan");
    const started = Date.now();
    while (!notices.some((x) => x["type"] === "site.route.changed" && x["routeId"] === routeId)) {
      if (Date.now() - started > 5_000) throw new Error("no site.route.changed event");
      await new Promise((r) => setTimeout(r, 100));
    }
    await s.superuser.query("UNLISTEN hf_live_site");
    const audits = await s.superuser.query<{
      actor_kind: string;
      details: { map_version_id: string };
    }>(
      `SELECT actor_kind, details FROM app.audit_events
       WHERE tenant_id = $1 AND action = 'routes.validity.flagged' AND target_id = $2
         AND details->>'map_version_id' = (SELECT id::text FROM app.map_versions WHERE site_id = $3 AND number = $4)`,
      [t.tenantId, routeId, site, flagged.mapVersion],
    );
    // Exactly one entry and one event for this answer; the actor's restore is tested in
    // route-validity-put.int.test.ts.
    expect(audits.rows.map((r) => r.actor_kind)).toEqual(["system"]);
    expect(
      notices.filter((x) => x["type"] === "site.route.changed" && x["routeId"] === routeId).length,
    ).toBe(1);
  });

  it("stores one answer when two list reads race, without a deadlock", async () => {
    const n = await publish(() => structuredClone(base));
    await settled(n);
    const m = await publish(() => structuredClone(base));
    // The tables first (a leg lookup stores no answer), then two first reads of the list race.
    await leg(m, EDITS.route.startNode, EDITS.route.poiNode);
    const [a, b] = await Promise.all([
      call<{ items: unknown[] }>(t, "GET", `/v1/sites/${site}/routes`),
      call<{ items: unknown[] }>(t, "GET", `/v1/sites/${site}/routes`),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const rows = await s.superuser.query(
      `SELECT count(*)::int AS c FROM app.route_validity rv JOIN app.map_versions v ON v.id = rv.map_version_id
       WHERE v.site_id = $1 AND v.number = $2 AND rv.engine_version = 1`,
      [site, m],
    );
    expect(rows.rows[0]).toEqual({ c: 1 });
  });
  it("keeps a route with a via-point valid, and needs a re-plan when its via edge goes (F-17b)", async () => {
    const { via, endLeg, edgeRemoved } = EDITS.viaRoute;
    const { startNode, endNode, poiNode } = EDITS.route;
    // Plan on a fresh copy of the base version, whatever earlier tests left current.
    const fresh = await publish(() => structuredClone(base));
    const first = await leg(fresh, startNode, poiNode); // waits for the tables
    const mapId = (await call<{ currentMapId: string }>(t, "GET", `/v1/sites/${site}/maps`)).body
      .currentMapId;
    const created = await call<{ id: string }>(t, "POST", `/v1/sites/${site}/routes`, {
      name: "Pump round via 15",
    });
    const id = created.body.id;
    const draft = await call<{ revision: number; fencing: number }>(
      t,
      "POST",
      `/v1/sites/${site}/routes/${id}/draft`,
    );
    const joined = await call<StoredLeg>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/${fresh}/route-leg?from=${poiNode}&to=${endNode}&via=${via}`,
    );
    expect(joined.status).toBe(200);
    expect(joined.body.nodes).toEqual(endLeg);
    const { nodes, anchors, hops, lengthM, timeS } = joined.body;
    const items = [first, { from: poiNode, to: endNode, nodes, anchors, hops, lengthM, timeS }];
    const saved = await call(t, "PUT", `/v1/sites/${site}/routes/${id}/draft`, {
      revision: draft.body.revision,
      fencing: draft.body.fencing,
      document: {
        robotModel: "GO2-W",
        startNode,
        endNode,
        stops: [{ poiId }],
        endLocked: true,
        endVia: [via],
        viaMapId: mapId,
        plan: null,
        legs: { versionNumber: fresh, items },
      },
    });
    expect(saved.status).toBe(200);
    const published = await call(t, "POST", `/v1/sites/${site}/routes/${id}/draft/publish`, {
      fencing: draft.body.fencing,
    });
    expect(published.status).toBe(201);
    const on = async (n: number): Promise<RouteValidity> => {
      for (const started = Date.now(); ;) {
        const res = await call<RouteValidity>(
          t,
          "GET",
          `/v1/sites/${site}/routes/${id}/versions/1/validity?mapVersion=${n}`,
        );
        if (res.body.state !== "evaluating") return res.body;
        if (Date.now() - started > 60_000) throw new Error(`version ${n} still evaluating`);
        await new Promise((r) => setTimeout(r, 500));
      }
    };
    expect((await on(fresh)).state).toBe("valid");
    const away = await publish((doc) => ({
      ...structuredClone(base),
      edges: doc.edges.map((e) =>
        sameEdge(e, EDITS.edits.awayFromRoute.edge) ? { ...e, speed: 0.3 } : e,
      ),
    }));
    expect((await on(away)).state).toBe("valid");
    const broken = await publish(() => ({
      ...structuredClone(base),
      edges: base.edges.filter((e) => !sameEdge(e, edgeRemoved.remove)),
    }));
    const v = await on(broken);
    expect(v.state).toBe("needs_replan");
    expect(codes(v)).toContain("hop_missing");
  });

  it("blocks a draft whose via node a map edit removed: route_via_missing (F-17b)", async () => {
    const { via } = EDITS.viaRoute;
    const mapId = (await call<{ currentMapId: string }>(t, "GET", `/v1/sites/${site}/maps`)).body
      .currentMapId;
    const created = await call<{ id: string }>(t, "POST", `/v1/sites/${site}/routes`, {
      name: "Pump round, via removed",
    });
    const id = created.body.id;
    const draft = await call<{ revision: number; fencing: number }>(
      t,
      "POST",
      `/v1/sites/${site}/routes/${id}/draft`,
    );
    const { startNode, endNode } = EDITS.route;
    const saved = await call(t, "PUT", `/v1/sites/${site}/routes/${id}/draft`, {
      revision: draft.body.revision,
      fencing: draft.body.fencing,
      document: {
        robotModel: "GO2-W",
        startNode,
        endNode,
        stops: [{ poiId, locked: false, via: [] }],
        endLocked: true,
        endVia: [via],
        viaMapId: mapId,
        plan: null,
        legs: { versionNumber: null, items: [] },
      },
    });
    expect(saved.status).toBe(200);
    // A map edit takes node 15 and its edges away.
    const without = await publish(() => ({
      ...structuredClone(base),
      nodes: base.nodes.filter((n) => n.id !== via),
      edges: base.edges.filter((e) => e.a !== via && e.b !== via),
    }));
    await leg(without, startNode, endNode); // waits for the tables
    const findings = await call<{ findings: { rule: string }[] }>(
      t,
      "GET",
      `/v1/sites/${site}/routes/${id}/draft/findings`,
    );
    expect(findings.body.findings.map((f) => f.rule)).toContain("route_via_missing");
  });
});
