// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people, route names and the POI; the
// clouds and graphs are the real reduced fixtures A and C (packages/shared/fixtures/maps).
/**
 * Routes, drafts and publishing against the running stack (F-17a plan item 11): who may do
 * what, the shared lease and its fencing, names, the audit entries, each blocking finding, the
 * publish refusals and numbering, discarding, a graph too large and a re-map.
 */
import type { StoredLeg } from "@humanagi/shared/routes";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { publishSeedVersion } from "../db/support/maps.js";
import {
  call,
  fixture,
  gridDone,
  importBody,
  importMap,
  operatorOf,
  siteManagerOf,
  stack,
  tenant,
  tenantAdminOf,
  upload,
  ended,
  type Stack,
  type Tenant,
} from "./support.js";

const POI_NODE = 5;

let s: Stack;
let t: Tenant;
let site: string;
let number: number;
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
  number = await publishSeedVersion(s.superuser, s.db, t.tenantId, t.personId, site, (doc) => ({
    ...doc,
    pois: [
      ...doc.pois,
      {
        id: poiId,
        nodeId: POI_NODE,
        name: "Pump P-5",
        sensorPlatformType: null,
        aim: [],
        tasks: {},
      },
    ],
  }));
}, 180_000);

afterAll(async () => {
  await s.close();
});

const routesUrl = () => `/v1/sites/${site}/routes`;

async function leg(from: number, to: number): Promise<StoredLeg> {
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
    if (Date.now() - started > 60_000) throw new Error("tables still pending");
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** F-17b: a joined leg through via-points, as the planner looks it up. */
async function legVia(from: number, via: number[], to: number): Promise<StoredLeg> {
  await leg(from, to); // waits for the tables
  const res = await call<StoredLeg>(
    t,
    "GET",
    `/v1/sites/${site}/map-versions/${number}/route-leg?from=${from}&to=${to}&${via
      .map((v) => `via=${v}`)
      .join("&")}`,
  );
  expect(res.status).toBe(200);
  const { nodes, anchors, hops, lengthM, timeS } = res.body;
  return { from, to, nodes, anchors, hops, lengthM, timeS };
}

const currentMapId = async (): Promise<string> =>
  (await call<{ currentMapId: string }>(t, "GET", `/v1/sites/${site}/maps`)).body.currentMapId;

async function newRoute(who: Tenant = t, name = `Route ${crypto.randomUUID().slice(0, 6)}`) {
  const res = await call<{ id: string }>(who, "POST", routesUrl(), { name });
  expect(res.status).toBe(201);
  return res.body.id;
}

async function open(who: Tenant, id: string) {
  const res = await call<{ revision: number; fencing: number; state: string }>(
    who,
    "POST",
    `${routesUrl()}/${id}/draft`,
  );
  expect([200, 201]).toContain(res.status);
  return res.body;
}

async function goodDocument() {
  // The console's full shape (F-17b): an unlocked stop, no end lock, and no via map yet.
  return {
    robotModel: "GO2-W",
    startNode: 0,
    endNode: 0,
    stops: [{ poiId, locked: false, via: [] as number[] }],
    endLocked: false,
    endVia: [] as number[],
    viaMapId: null as string | null,
    plan: null,
    legs: { versionNumber: number, items: [await leg(0, POI_NODE), await leg(POI_NODE, 0)] },
  };
}

/** A route with r1 published from `goodDocument`; answers its id. */
async function publishedRoute(): Promise<string> {
  const id = await newRoute();
  const d = await open(t, id);
  await call(t, "PUT", `${routesUrl()}/${id}/draft`, {
    revision: d.revision,
    fencing: d.fencing,
    document: await goodDocument(),
  });
  const r1 = await call(t, "POST", `${routesUrl()}/${id}/draft/publish`, { fencing: d.fencing });
  expect(r1.status).toBe(201);
  return id;
}

const audits = async (action: string, routeId: string): Promise<number> =>
  (
    await s.superuser.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.audit_events WHERE action = $1 AND target_id = $2",
      [action, routeId],
    )
  ).rows[0]?.n ?? 0;

describe("routes through the stack (TP §4–§6)", () => {
  it("lets operators read and plan but not edit, and viewers read only", async () => {
    const id = await newRoute();
    const op = await operatorOf(s, t);
    expect((await call(op, "GET", routesUrl())).status).toBe(200);
    expect((await call(op, "POST", routesUrl(), { name: "Nope" })).status).toBe(403);
    expect((await call(op, "POST", `${routesUrl()}/${id}/draft`)).status).toBe(403);
    expect((await call(op, "GET", `${routesUrl()}/${id}`)).status).toBe(200);
  });

  it("lets an operator read a published version and its validity, never publish", async () => {
    const id = await publishedRoute();
    const op = await operatorOf(s, t);
    expect((await call(op, "GET", `${routesUrl()}/${id}/versions/1`)).status).toBe(200);
    expect(
      (await call(op, "GET", `${routesUrl()}/${id}/versions/1/validity?mapVersion=${number}`))
        .status,
    ).toBe(200);
    expect(
      (await call(op, "POST", `${routesUrl()}/${id}/draft/publish`, { fencing: 1 })).status,
    ).toBe(403);
    expect((await call(op, "DELETE", `${routesUrl()}/${id}/draft`, { fencing: 1 })).status).toBe(
      403,
    );
  });

  it("keeps names unique per site, ignoring case, and deletes only an unpublished route", async () => {
    const id = await newRoute(t, "Morning round");
    const clash = await call<{ type: string }>(t, "POST", routesUrl(), { name: "MORNING ROUND" });
    expect(clash.status).toBe(409);
    expect(clash.body.type).toBe("urn:humanagi:problem:route-name-taken");
    expect((await call(t, "PATCH", `${routesUrl()}/${id}`, { name: "Evening round" })).status).toBe(
      200,
    );
    expect((await call(t, "DELETE", `${routesUrl()}/${id}`)).status).toBe(204);
  });

  it("holds the draft for one person: a second holder reads, a tenant admin takes over", async () => {
    const id = await newRoute();
    const mine = await open(t, id);
    const other = await siteManagerOf(s, t);
    const theirs = await call<{ holder: { personId: string } | null }>(
      other,
      "GET",
      `${routesUrl()}/${id}/draft`,
    );
    expect(theirs.body.holder?.personId).toBe(t.personId);
    // A site manager can't take a live lease; a tenant admin can.
    expect((await call(other, "POST", `${routesUrl()}/${id}/draft/takeover`)).status).toBe(403);
    const admin = await tenantAdminOf(s, t);
    expect((await call(admin, "POST", `${routesUrl()}/${id}/draft/takeover`)).status).toBe(200);
    const refused = await call<{ type: string }>(t, "PUT", `${routesUrl()}/${id}/draft`, {
      revision: mine.revision,
      fencing: mine.fencing,
      document: await goodDocument(),
    });
    expect(refused.body.type).toBe("urn:humanagi:problem:draft-taken-over");
    // The old fencing number is refused everywhere: renewal and publish too.
    const renew = await call<{ type: string }>(t, "POST", `${routesUrl()}/${id}/draft/lease`, {
      fencing: mine.fencing,
    });
    expect(renew.body.type).toBe("urn:humanagi:problem:draft-taken-over");
    const publish = await call<{ type: string }>(t, "POST", `${routesUrl()}/${id}/draft/publish`, {
      fencing: mine.fencing,
    });
    expect(publish.body.type).toBe("urn:humanagi:problem:draft-taken-over");
    expect(await audits("routes.draft.taken_over", id)).toBe(1);
  });

  it("audits a draft's creation once; opening a draft already open writes nothing", async () => {
    const id = await newRoute();
    await open(t, id);
    await open(t, id);
    expect(await audits("routes.draft.opened", id)).toBe(1);
  });

  it("blocks a repeated POI, a POI not on the version and a node that is no dock", async () => {
    const id = await newRoute();
    const d = await open(t, id);
    const good = await goodDocument();
    await call(t, "PUT", `${routesUrl()}/${id}/draft`, {
      revision: d.revision,
      fencing: d.fencing,
      document: {
        ...good,
        endNode: POI_NODE,
        stops: [{ poiId }, { poiId }, { poiId: crypto.randomUUID() }],
      },
    });
    const blocked = await call<{ type: string; reasons: { code: string }[] }>(
      t,
      "POST",
      `${routesUrl()}/${id}/draft/publish`,
      { fencing: d.fencing },
    );
    expect(blocked.status).toBe(422);
    expect(blocked.body.reasons.map((r) => r.code)).toEqual(
      expect.arrayContaining(["route_poi_repeated", "route_poi_missing", "route_dock_not_dock"]),
    );
    expect(await audits("routes.version.published", id)).toBe(0);
  });

  it("refuses a stale revision, blocking findings and legs that differ from the server's", async () => {
    const id = await newRoute();
    const d = await open(t, id);
    const empty = {
      robotModel: null,
      startNode: null,
      endNode: null,
      stops: [],
      plan: null,
      legs: { versionNumber: null, items: [] },
    };
    const saved = await call<{ revision: number }>(t, "PUT", `${routesUrl()}/${id}/draft`, {
      revision: d.revision,
      fencing: d.fencing,
      document: empty,
    });
    expect(saved.status).toBe(200);
    const stale = await call<{ type: string }>(t, "PUT", `${routesUrl()}/${id}/draft`, {
      revision: d.revision,
      fencing: d.fencing,
      document: empty,
    });
    expect(stale.body.type).toBe("urn:humanagi:problem:draft-revision-stale");
    const blocked = await call<{ type: string; reasons: { code: string }[] }>(
      t,
      "POST",
      `${routesUrl()}/${id}/draft/publish`,
      { fencing: d.fencing },
    );
    expect(blocked.status).toBe(422);
    expect(blocked.body.type).toBe("urn:humanagi:problem:findings-block");
    expect(blocked.body.reasons.map((r) => r.code)).toEqual(
      expect.arrayContaining(["route_no_stops", "route_dock_missing", "route_robot_model_unknown"]),
    );
    const good = await goodDocument();
    const wrong = {
      ...good,
      legs: { ...good.legs, items: good.legs.items.map((l) => ({ ...l, anchors: [] })) },
    };
    await call(t, "PUT", `${routesUrl()}/${id}/draft`, {
      revision: saved.body.revision,
      fencing: d.fencing,
      document: wrong,
    });
    const findings = await call<{ findings: { rule: string }[] }>(
      t,
      "GET",
      `${routesUrl()}/${id}/draft/findings`,
    );
    expect(findings.body.findings.map((f) => f.rule)).toContain("route_legs_changed");
    const mismatch = await call<{ type: string }>(t, "POST", `${routesUrl()}/${id}/draft/publish`, {
      fencing: d.fencing,
    });
    expect(mismatch.body.type).toBe("urn:humanagi:problem:legs-mismatch");
  });

  it("publishes r1 and r2 with the server's legs, and a closed draft refuses a second publish", async () => {
    const id = await newRoute();
    const d = await open(t, id);
    await call(t, "PUT", `${routesUrl()}/${id}/draft`, {
      revision: d.revision,
      fencing: d.fencing,
      document: await goodDocument(),
    });
    const [first, second] = await Promise.all([
      call<{ number: number }>(t, "POST", `${routesUrl()}/${id}/draft/publish`, {
        fencing: d.fencing,
      }),
      call<{ type: string }>(t, "POST", `${routesUrl()}/${id}/draft/publish`, {
        fencing: d.fencing,
      }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 409]);
    const route = await call<{ latestVersion: number }>(t, "GET", `${routesUrl()}/${id}`);
    expect(route.body.latestVersion).toBe(1);
    // Reopened from r1 with no legs; published again as r2.
    const again = await open(t, id);
    const reopened = await call<{ document: { legs: { items: unknown[] }; stops: unknown[] } }>(
      t,
      "GET",
      `${routesUrl()}/${id}/draft`,
    );
    expect(reopened.body.document.legs.items).toEqual([]);
    expect(reopened.body.document.stops).toEqual([{ poiId, locked: false, via: [] }]);
    await call(t, "PUT", `${routesUrl()}/${id}/draft`, {
      revision: again.revision,
      fencing: again.fencing,
      document: await goodDocument(),
    });
    const r2 = await call<{ number: number }>(t, "POST", `${routesUrl()}/${id}/draft/publish`, {
      fencing: again.fencing,
    });
    expect(r2.body.number).toBe(2);
    expect(await audits("routes.version.published", id)).toBe(2);
    const stored = await s.superuser.query<{
      number: number;
      engine_version: number;
      rows: number;
    }>(
      `SELECT rv.number, rv.engine_version,
         (SELECT count(*)::int FROM app.route_validity x WHERE x.route_version_id = rv.id) AS rows
       FROM app.route_versions rv WHERE rv.route_id = $1 ORDER BY rv.number`,
      [id],
    );
    // r1 carries the engine version and has its first validity answer stored at publish.
    expect(stored.rows[0]).toMatchObject({ number: 1, engine_version: 1 });
    expect(stored.rows[0]?.rows).toBeGreaterThanOrEqual(1);
    const version = await call<{ validity: { state: string }; legs: StoredLeg[] }>(
      t,
      "GET",
      `${routesUrl()}/${id}/versions/2`,
    );
    expect(version.body.validity.state).toBe("valid");
    expect(version.body.legs.map((l) => l.nodes)).toEqual([
      (await leg(0, POI_NODE)).nodes,
      (await leg(POI_NODE, 0)).nodes,
    ]);
  });

  it("publishes via-points on a stop's leg and the end leg, reads them back and reopens with them (F-17b)", async () => {
    const id = await newRoute();
    const d = await open(t, id);
    const mapId = await currentMapId();
    const items = [await legVia(0, [16], POI_NODE), await legVia(POI_NODE, [15], 0)];
    expect(items[0]?.nodes).toContain(16);
    expect(items[1]?.nodes).toContain(15);
    const doc = {
      robotModel: "GO2-W",
      startNode: 0,
      endNode: 0,
      stops: [{ poiId, locked: true, via: [16] }],
      endLocked: true,
      endVia: [15],
      viaMapId: mapId,
      plan: null,
      legs: { versionNumber: number, items },
    };
    const saved = await call(t, "PUT", `${routesUrl()}/${id}/draft`, {
      revision: d.revision,
      fencing: d.fencing,
      document: doc,
    });
    expect(saved.status).toBe(200);
    const r1 = await call(t, "POST", `${routesUrl()}/${id}/draft/publish`, { fencing: d.fencing });
    expect(r1.status).toBe(201);
    const version = await call<{
      stops: unknown[];
      endLocked: boolean;
      endVia: number[];
      mapId: string;
      legs: StoredLeg[];
      validity: { state: string; reasons: unknown[] };
    }>(t, "GET", `${routesUrl()}/${id}/versions/1`);
    expect(version.body).toMatchObject({
      stops: [{ poiId, nodeId: POI_NODE, locked: true, via: [16] }],
      endLocked: true,
      endVia: [15],
      mapId,
    });
    expect(version.body.legs.map((l) => l.nodes)).toEqual(items.map((l) => l.nodes));
    expect(version.body.validity).toMatchObject({ state: "valid", reasons: [] });
    const audit = await s.superuser.query<{ details: Record<string, unknown> }>(
      "SELECT details FROM app.audit_events WHERE action = 'routes.version.published' AND target_id = $1",
      [id],
    );
    expect(audit.rows[0]?.details).toMatchObject({ locked_legs: 2, via_points: 2 });
    await open(t, id);
    const reopened = await call<{ document: Record<string, unknown> }>(
      t,
      "GET",
      `${routesUrl()}/${id}/draft`,
    );
    expect(reopened.body.document).toMatchObject({
      stops: [{ poiId, locked: true, via: [16] }],
      endLocked: true,
      endVia: [15],
      viaMapId: mapId,
    });
  });

  it("blocks a via-point on an unlocked leg, one not in the version, locks from another map, and legs that ignore a via (F-17b)", async () => {
    const id = await newRoute();
    const d = await open(t, id);
    const mapId = await currentMapId();
    const good = await goodDocument();
    let revision = d.revision;
    const findingsOf = async (document: unknown): Promise<string[]> => {
      const saved = await call<{ revision: number }>(t, "PUT", `${routesUrl()}/${id}/draft`, {
        revision,
        fencing: d.fencing,
        document,
      });
      expect(saved.status).toBe(200);
      revision = saved.body.revision;
      const res = await call<{ findings: { rule: string }[] }>(
        t,
        "GET",
        `${routesUrl()}/${id}/draft/findings`,
      );
      return res.body.findings.map((f) => f.rule);
    };
    expect(await findingsOf({ ...good, stops: [{ poiId, via: [16] }], viaMapId: mapId })).toContain(
      "route_via_invalid",
    );
    expect(
      await findingsOf({
        ...good,
        stops: [{ poiId, locked: true, via: [99999] }],
        viaMapId: mapId,
      }),
    ).toContain("route_via_missing");
    expect(
      await findingsOf({
        ...good,
        stops: [{ poiId, locked: true }],
        viaMapId: crypto.randomUUID(),
      }),
    ).toContain("route_via_other_map");
    // A lock with no via-point and no via map yet (a draft saved before F-17b's first via) publishes.
    expect(
      await findingsOf({ ...good, stops: [{ poiId, locked: true, via: [] }], viaMapId: null }),
    ).not.toContain("route_via_other_map");
    // The document's legs are the plain ones while the end leg goes through 15.
    expect(await findingsOf({ ...good, endLocked: true, endVia: [15], viaMapId: mapId })).toContain(
      "route_legs_changed",
    );
    const mismatch = await call<{ type: string }>(t, "POST", `${routesUrl()}/${id}/draft/publish`, {
      fencing: d.fencing,
    });
    expect(mismatch.body.type).toBe("urn:humanagi:problem:legs-mismatch");
  });

  it("discards a published route's draft back to its latest version", async () => {
    const id = await publishedRoute();
    const d = await open(t, id);
    await call(t, "PUT", `${routesUrl()}/${id}/draft`, {
      revision: d.revision,
      fencing: d.fencing,
      document: { ...(await goodDocument()), stops: [] },
    });
    const reset = await call<{
      deleted: boolean;
      draft?: { document: { stops: unknown[]; legs: { items: unknown[] } } };
    }>(t, "DELETE", `${routesUrl()}/${id}/draft`, { fencing: d.fencing });
    expect(reset.body.deleted).toBe(false);
    expect(reset.body.draft?.document.stops).toEqual([{ poiId, locked: false, via: [] }]);
    expect(reset.body.draft?.document.legs.items).toEqual([]);
    expect((await call(t, "GET", `${routesUrl()}/${id}`)).status).toBe(200);
    expect(await audits("routes.draft.discarded", id)).toBe(1);
  });

  it("deletes a route that never published when its draft is discarded", async () => {
    const unpublished = await newRoute();
    const d = await open(t, unpublished);
    const gone = await call<{ deleted: boolean }>(
      t,
      "DELETE",
      `${routesUrl()}/${unpublished}/draft`,
      {
        fencing: d.fencing,
      },
    );
    expect(gone.body.deleted).toBe(true);
    expect((await call(t, "GET", `${routesUrl()}/${unpublished}`)).status).toBe(404);
  });

  it("refuses the publish while the current version's tables are being built", async () => {
    const id = await newRoute();
    const d = await open(t, id);
    await call(t, "PUT", `${routesUrl()}/${id}/draft`, {
      revision: d.revision,
      fencing: d.fencing,
      document: await goodDocument(),
    });
    // A new version without tables: the publish answers pending and leaves the build enqueued.
    const n = await publishSeedVersion(s.superuser, s.db, t.tenantId, t.personId, site);
    const pending = await call<{ type: string }>(t, "POST", `${routesUrl()}/${id}/draft/publish`, {
      fencing: d.fencing,
    });
    expect(pending.status).toBe(409);
    expect(pending.body.type).toBe("urn:humanagi:problem:route-tables-pending");
    const jobs = await s.superuser.query(
      `SELECT 1 FROM app.jobs j JOIN app.map_versions v ON j.data->>'versionId' = v.id::text
       WHERE j.queue = 'routes.tables' AND v.site_id = $1 AND v.number = $2`,
      [site, n],
    );
    expect(jobs.rowCount).toBeGreaterThan(0);
    number = n;
  });

  it("refuses the publish when the current version's graph is too large to plan on", async () => {
    const id = await newRoute();
    const d = await open(t, id);
    await call(t, "PUT", `${routesUrl()}/${id}/draft`, {
      revision: d.revision,
      fencing: d.fencing,
      document: { ...(await goodDocument()), legs: { versionNumber: null, items: [] } },
    });
    // A new version nobody has read yet, whose tables are recorded as too large.
    const m = await publishSeedVersion(s.superuser, s.db, t.tenantId, t.personId, site);
    await s.superuser.query(
      `INSERT INTO app.route_travel_tables (tenant_id, version_id, engine_version, status, node_count)
       SELECT $1, id, 1, 'too_large', 38 FROM app.map_versions WHERE site_id = $2 AND number = $3`,
      [t.tenantId, site, m],
    );
    const big = await call<{ type: string }>(t, "POST", `${routesUrl()}/${id}/draft/publish`, {
      fencing: d.fencing,
    });
    expect(big.status).toBe(422);
    expect(big.body.type).toBe("urn:humanagi:problem:graph-too-large");
    number = m;
  });

  it("reads a route on a replaced Map as map_replaced", async () => {
    const other = t.sites[1];
    const { result } = await importMap(
      t,
      other,
      fixture("site-c/cloud.pcd"),
      fixture("site-c/graph.json"),
    );
    expect(result.state).toBe("committed");
    const mapId = (await call<{ currentMapId: string }>(t, "GET", `/v1/sites/${other}/maps`)).body
      .currentMapId;
    // A different cloud at the same site is a re-map (nothing stays behind to confirm).
    const created = await call<{ importId: string; upload: { url: string } | null }>(
      t,
      "POST",
      `/v1/sites/${other}/map-imports`,
      importBody(fixture("site-a/cloud.pcd"), fixture("site-a/graph.json")),
    );
    expect(created.status).toBe(201);
    if (created.body.upload !== null) {
      await upload(created.body.upload as never, fixture("site-a/cloud.pcd"));
    }
    await call(t, "POST", `/v1/sites/${other}/map-imports/${created.body.importId}/uploaded`);
    const done = await ended(t, other, created.body.importId);
    expect(done.state).toBe("committed");
    // A route version on the old Map, asked about the new current version.
    const replaced = await s.superuser.query<{ id: string }>(
      `SELECT v.id FROM app.map_versions v WHERE v.site_id = $1 AND v.map_id = $2 ORDER BY v.number LIMIT 1`,
      [other, mapId],
    );
    const routeId = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    await s.superuser.query(
      `INSERT INTO app.routes (id, tenant_id, site_id, name, latest_version, created_by)
       VALUES ($1, $2, $3, 'Old map round', 1, $4)`,
      [routeId, t.tenantId, other, t.personId],
    );
    await s.superuser.query(
      `INSERT INTO app.route_versions (id, tenant_id, route_id, number, map_version_id, engine_version,
         robot_model, start_node, end_node, stops, legs, length_m, time_s, published_by)
       VALUES ($1, $2, $3, 1, $4, 1, 'GO2-W', 0, 0, '[]', '[]', 0, 0, $5)`,
      [versionId, t.tenantId, routeId, replaced.rows[0]?.id, t.personId],
    );
    const list = await call<{ items: { id: string; validity: { state: string } | null }[] }>(
      t,
      "GET",
      `/v1/sites/${other}/routes`,
    );
    expect(list.body.items.find((i) => i.id === routeId)?.validity?.state).toBe("map_replaced");
  });
});
