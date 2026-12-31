// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people and the POI name; the cloud and
// graph are the real reduced fixture C (packages/shared/fixtures/maps), and the expected leg is
// the Python engine's golden leg on that graph (packages/shared/fixtures/routes).
/**
 * Travel tables against the running stack (F-16 plan item 20): an import and a publish each
 * lead the worker to build a version's tables, and a leg lookup through Nginx answers from them.
 */
import { readFileSync } from "node:fs";
import type { MapDocument } from "@humanagi/shared/maps/editor";
import { validateRoutePlanResult, type RouteLeg } from "@humanagi/shared/routes";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

let s: Stack;

beforeAll(async () => {
  s = await stack();
});

afterAll(async () => {
  await s.close();
});

const cloudC = fixture("site-c/cloud.pcd");
const graphC = fixture("site-c/graph.json");
const GOLDEN = JSON.parse(
  readFileSync(
    new URL("../../../../packages/shared/fixtures/routes/golden-legs-site-c.json", import.meta.url),
    "utf8",
  ),
) as { legs: Record<string, RouteLeg> };

/** The parts of a plan result the test reads (the contract schema checks the rest). */
interface RoutePlanResult {
  stops: { kind: string; nodeId: number }[];
}

interface Draft {
  mapId: string;
  revision: number;
  fencing: number;
  document: MapDocument;
}

/** Polls the lookup until the worker has built the tables (409 until then). */
async function legOnceBuilt(
  t: Tenant,
  site: string,
  number: number,
  from: number,
  to: number,
): Promise<RouteLeg> {
  const started = Date.now();
  for (;;) {
    const res = await call<RouteLeg & { type?: string }>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/${number}/route-leg?from=${from}&to=${to}`,
    );
    if (res.status === 200) return res.body;
    expect(res.status).toBe(409);
    if (Date.now() - started > 60_000) throw new Error(`tables of version ${number} still pending`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

function expectLeg(got: RouteLeg, want: RouteLeg, sameNeighbourOrder = true): void {
  expect(got.nodes).toEqual(want.nodes);
  if (sameNeighbourOrder) {
    expect(got.anchors).toEqual(want.anchors);
  } else {
    // Anchors follow the legacy BFS, which reads each node's neighbour order; a publish writes
    // neighbours sorted (route rows and the graph file alike), so only their shape is fixed.
    expect(got.anchors.at(-1)).toBe(want.nodes.at(-1));
    expect(got.anchors.every((a) => got.nodes.includes(a))).toBe(true);
    expect(got.anchorCount).toBe(got.anchors.length);
  }
  expect(got.hops.map((h) => [h.a, h.b, h.speedSource, h.blind])).toEqual(
    want.hops.map((h) => [h.a, h.b, h.speedSource, h.blind]),
  );
  expect(Math.abs(got.lengthM - want.lengthM)).toBeLessThanOrEqual(1.0001e-3);
  expect(Math.abs(got.timeS - want.timeS)).toBeLessThanOrEqual(1.0001e-3);
}

describe("travel tables through the stack", () => {
  it("builds tables at import and at publish, and a leg lookup answers from them", async () => {
    const t = await tenant(s);
    const site = t.sites[0];
    const { result } = await importMap(t, site, cloudC, graphC);
    expect(result.state).toBe("committed");
    await gridDone(t, site, 1);

    const [key, want] = Object.entries(GOLDEN.legs).find(([, l]) => l.anchorCount > 1) as [
      string,
      RouteLeg,
    ];
    const [from, to] = key.split(">").map(Number) as [number, number];
    expectLeg(await legOnceBuilt(t, site, 1, from, to), want);

    const unknown = await call<{ type: string }>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/1/route-leg?from=0&to=99999`,
    );
    expect(unknown.status).toBe(422);
    expect(unknown.body.type).toBe("urn:humanagi:problem:unknown-node");

    // A publish with one POI added: the worker's publish commit enqueues the new version's tables.
    const mapId = (await call<{ currentMapId: string }>(t, "GET", `/v1/sites/${site}/maps`)).body
      .currentMapId;
    const draftUrl = `/v1/sites/${site}/maps/${mapId}/draft`;
    const draft = (await call<Draft>(t, "POST", draftUrl)).body;
    const valve = crypto.randomUUID();
    const document = {
      ...draft.document,
      pois: [
        ...draft.document.pois,
        {
          id: valve,
          nodeId: 9,
          name: "Valve V-7",
          sensorPlatformType: null,
          aim: [],
          tasks: {},
        },
      ],
    };
    const saved = await call<{ revision: number }>(t, "PUT", draftUrl, {
      revision: draft.revision,
      fencing: draft.fencing,
      document,
    });
    expect(saved.status).toBe(200);
    const f = (
      await call<{ inheritable: { rule: string; id: string }[] }>(t, "GET", `${draftUrl}/findings`)
    ).body;
    const published = await call<{ publishId: string }>(t, "POST", `${draftUrl}/publish`, {
      fencing: draft.fencing,
      revision: saved.body.revision,
      acknowledged: f.inheritable.map((x) => `${x.rule}:${x.id}`),
    });
    expect(published.status).toBe(202);
    const started = Date.now();
    let number = 0;
    while (number === 0) {
      const p = await call<{ state: string; versionNumber: number | null }>(
        t,
        "GET",
        `/v1/sites/${site}/map-publishes/${published.body.publishId}`,
      );
      if (p.body.state !== "queued") {
        expect(p.body.state).toBe("committed");
        number = p.body.versionNumber ?? -1;
      } else if (Date.now() - started > 60_000) {
        throw new Error("publish still queued");
      } else {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    expect(number).toBe(2);
    const second = await legOnceBuilt(t, site, 2, from, to);
    expectLeg(second, want, false);
    expect(Math.abs(second.timeS - want.timeS)).toBeLessThanOrEqual(1.0001e-3);

    // P2: a plan through Nginx; the worker's plan slot answers it and publishes the live event.
    const notices: Record<string, unknown>[] = [];
    await s.superuser.query("LISTEN hf_live_site");
    s.superuser.on("notification", (n) => {
      if (n.payload !== undefined) notices.push(JSON.parse(n.payload) as Record<string, unknown>);
    });
    const asked = await call<{ planId: string }>(t, "POST", `/v1/sites/${site}/route-plans`, {
      mapVersion: 2,
      robotModel: "GO2-W",
      stops: [{ poiId: valve }],
      order: { kind: "free" },
    });
    expect(asked.status).toBe(202);
    const planId = asked.body.planId;
    let planned: { state: string; result: RoutePlanResult | null } | undefined;
    const t0 = Date.now();
    while (planned === undefined || planned.state === "pending") {
      if (Date.now() - t0 > 30_000) throw new Error("plan still pending");
      await new Promise((r) => setTimeout(r, 300));
      planned = (
        await call<typeof planned & object>(t, "GET", `/v1/sites/${site}/route-plans/${planId}`)
      ).body;
    }
    expect(["ok", "ok_with_warnings"]).toContain(planned.state);
    expect(validateRoutePlanResult(planned.result)).toBe(true);
    const visits = (planned.result?.stops ?? []).map((x) => [x.kind, x.nodeId]);
    expect(visits).toEqual([
      ["start", 0],
      ["poi", 9],
      ["end", 0],
    ]);
    const t1 = Date.now();
    while (!notices.some((n) => n["planId"] === planId)) {
      if (Date.now() - t1 > 5_000) throw new Error("no site.route_plan.finished event");
      await new Promise((r) => setTimeout(r, 100));
    }
    await s.superuser.query("UNLISTEN hf_live_site");

    const rows = await s.superuser.query<{ status: string; engine_version: number }>(
      "SELECT status, engine_version FROM app.route_travel_tables WHERE tenant_id = $1",
      [t.tenantId],
    );
    expect(rows.rows).toEqual([
      { status: "ready", engine_version: 1 },
      { status: "ready", engine_version: 1 },
    ]);
  });
});
