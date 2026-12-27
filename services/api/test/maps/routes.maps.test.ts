// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people and the POI name; the cloud and
// graph are the real reduced fixture C (packages/shared/fixtures/maps), and the expected leg is
// the Python engine's golden leg on that graph (packages/shared/fixtures/routes).
/**
 * Travel tables against the running stack (F-16 plan item 20): an import and a publish each
 * lead the worker to build a version's tables, and a leg lookup through Nginx answers from them.
 */
import { readFileSync } from "node:fs";
import type { MapDocument } from "@humanagi/shared/maps/editor";
import type { RouteLeg } from "@humanagi/shared/routes";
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
    const document = {
      ...draft.document,
      pois: [
        ...draft.document.pois,
        {
          id: crypto.randomUUID(),
          nodeId: 9,
          name: "Valve V-7",
          sensorPlatformType: null,
          aim: [],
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
