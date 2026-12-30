// Synthetic test data: tenants, sites, versions, POIs, people and plans are not real
// (CLAUDE.md §5.2).
/**
 * F-16 plan requests and reads over the in-memory database (plan item 31): the
 * request schema, the checks of TP §8 step 1 in order, the supersede before the
 * caps, the caps' 429s with Retry-After, the enqueue and insert, the read, the
 * capability per role and the rate limit. The same SQL against PostgreSQL is in
 * test/db/route-plans.int.test.ts.
 */
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type { Grant } from "@humanagi/shared/access";
import { MemoryLiveBus } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { checkStops, hasCycle } from "../db/route-plans.js";
import { PROBLEM_TYPES, type ProblemSlug } from "../plugins/problem.js";
import { buildServer } from "../server.js";
import { FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";

const SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const OTHER_SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";
const MAP = "4a000000-0000-4000-8000-000000000001";
const VERSION = "4b000000-0000-4000-8000-000000000001";
const MODEL = "6c000000-0000-4000-8000-000000000001";
const POI_A = "70000000-0000-4000-8000-00000000000a";
const POI_B = "70000000-0000-4000-8000-00000000000b";
const POI_C = "70000000-0000-4000-8000-00000000000c";
const PLAN = "d0000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-27T12:00:00Z");

const BODY = {
  mapVersion: 3,
  robotModel: "GO2-W",
  stops: [{ poiId: POI_A }, { poiId: POI_B }],
  order: { kind: "free" },
};

interface World {
  recent: number;
  tenantDepth: number;
  installDepth: number;
  nodes: number[];
  pois: string[];
  /** The stored plan row's state, request and result (F-17b skew guard). */
  plan: { state: string; reason: string | null; request: unknown; result: unknown };
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(world: Partial<World> = {}) {
  const w: World = {
    recent: 0,
    tenantDepth: 0,
    installDepth: 0,
    nodes: [0, 1, 2, 5, 6],
    pois: [POI_A, POI_B, POI_C],
    plan: {
      state: "infeasible",
      reason: "no_home",
      request: BODY,
      result: { outcome: "infeasible", stops: [] },
    },
    ...world,
  };
  const db = new FakeDb();
  const queries: { text: string; params: unknown[] }[] = [];
  db.onQuery = (text, params) => {
    queries.push({ text, params });
    if (text.includes("app.current_grants()")) return undefined;
    if (text.includes("pg_advisory_xact_lock")) return [{}];
    if (text.includes("JOIN app.map_versions v ON v.id = m.current_version_id")) {
      return params[0] === SITE ? [{ map_id: MAP, version_id: VERSION, number: 3 }] : [];
    }
    if (text.includes("FROM app.robot_models WHERE code")) {
      return params[0] === "GO2-W" ? [{ id: MODEL }] : [];
    }
    if (text.includes("FROM app.route_nodes")) {
      return (params[1] as number[])
        .filter((n) => w.nodes.includes(n))
        .map((n) => ({ node_id: n }));
    }
    if (text.includes("FROM app.map_pois")) {
      const node: Record<string, number> = { [POI_A]: 1, [POI_B]: 2, [POI_C]: 5 };
      return (params[1] as string[])
        .filter((p) => w.pois.includes(p))
        .map((p) => ({ poi_id: p, node_id: node[p] }));
    }
    if (text.includes("UPDATE app.route_plans")) return [];
    if (text.includes("requested_at > now() - interval")) return [{ n: w.recent }];
    if (text.includes("app.job_queue_depth")) {
      return [{ tenant: w.tenantDepth, install: w.installDepth }];
    }
    if (text.includes("app.job_enqueue")) return [{ id: "job-1" }];
    if (text.includes("INSERT INTO app.route_plans")) return [];
    if (text.includes("FROM app.route_plans r")) {
      if (params[0] !== PLAN || params[1] !== SITE) return [];
      return [
        {
          id: PLAN,
          site_id: SITE,
          map_id: MAP,
          version_id: VERSION,
          robot_model: "GO2-W",
          state: w.plan.state,
          reason: w.plan.reason,
          detail: null,
          request: w.plan.request,
          result: w.plan.result,
          requested_by: "8d000000-0000-4000-8000-000000000001",
          requested_by_name: "Person (synthetic)",
          requested_at: NOW,
          finished_at: NOW,
        },
      ];
    }
    return [];
  };
  const tenantId = db.addTenant("Tenant (synthetic)").tenantId;
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    live: { bus: new MemoryLiveBus(encodeLiveEvent) },
    logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    now: () => NOW,
    routePlans: { maxPending: 10, maxPendingTenant: 6 },
  });
  await app.ready();
  const headers = (grants: Grant[]) =>
    fakeTenantSession(db, { tenantId, grants, now: NOW }).headers;
  const operator = headers([{ role: "operator", siteId: SITE }]);
  const post = (body: unknown, as: Record<string, string> = operator, site = SITE) =>
    (app as FastifyInstance).inject({
      method: "POST",
      url: `/v1/sites/${site}/route-plans`,
      headers: { ...as, "content-type": "application/json" },
      payload: JSON.stringify(body),
    });
  const get = (plan: string, as: Record<string, string> = operator) =>
    (app as FastifyInstance).inject({
      method: "GET",
      url: `/v1/sites/${SITE}/route-plans/${plan}`,
      headers: as,
    });
  const index = (part: string) => queries.findIndex((q) => q.text.includes(part));
  return { post, get, headers, queries, index };
}

const typeOf = (slug: ProblemSlug) => PROBLEM_TYPES[slug].type;

describe("the stop checks", () => {
  it("finds cycles, including a pair of one POI with itself", () => {
    expect(hasCycle([])).toBe(false);
    expect(
      hasCycle([
        ["a", "b"],
        ["b", "c"],
      ]),
    ).toBe(false);
    expect(
      hasCycle([
        ["a", "b"],
        ["b", "c"],
        ["c", "a"],
      ]),
    ).toBe(true);
    expect(hasCycle([["a", "a"]])).toBe(true);
  });

  it("refuses duplicates, pairs outside the stops and cycles, in that order", () => {
    const refuse = (body: unknown) => {
      try {
        checkStops(body as Parameters<typeof checkStops>[0]);
        return null;
      } catch (err) {
        return (err as { slug: string }).slug;
      }
    };
    expect(refuse({ ...BODY, stops: [{ poiId: POI_A }, { poiId: POI_A.toUpperCase() }] })).toBe(
      "duplicate-stop",
    );
    expect(refuse({ ...BODY, order: { kind: "partial", pairs: [[POI_A, POI_C]] } })).toBe(
      "pair-not-in-stops",
    );
    expect(
      refuse({
        ...BODY,
        order: {
          kind: "partial",
          pairs: [
            [POI_A, POI_B],
            [POI_B, POI_A],
          ],
        },
      }),
    ).toBe("order-has-cycle");
    expect(refuse({ ...BODY, order: { kind: "partial", pairs: [[POI_A, POI_B]] } })).toBeNull();
  });
});

describe("POST …/route-plans", () => {
  it("supersedes, checks the caps, enqueues the job and inserts the row; answers 202", async () => {
    const { post, queries, index } = await start();
    const res = await post({ ...BODY, start: { nodeId: 0 }, end: { nodeId: 2 } });
    expect(res.statusCode).toBe(202);
    const { planId } = res.json<{ planId: string }>();
    expect(planId).toMatch(/^[0-9a-f-]{36}$/);
    expect(index("pg_advisory_xact_lock")).toBeLessThan(index("UPDATE app.route_plans"));
    expect(index("UPDATE app.route_plans")).toBeLessThan(index("requested_at > now()"));
    expect(index("app.job_queue_depth")).toBeLessThan(index("app.job_enqueue"));
    expect(index("app.job_enqueue")).toBeLessThan(index("INSERT INTO app.route_plans"));
    const enqueue = queries[index("app.job_enqueue")];
    expect(enqueue?.params[0]).toBe("plan.route");
    expect(JSON.parse(enqueue?.params[1] as string)).toEqual({ planId });
    expect(JSON.parse(enqueue?.params[2] as string)).toEqual({ expireInSeconds: 60 });
    const insert = queries[index("INSERT INTO app.route_plans")];
    expect(insert?.params).toEqual([
      planId,
      SITE,
      MAP,
      VERSION,
      MODEL,
      expect.any(String),
      JSON.stringify({ ...BODY, start: { nodeId: 0 }, end: { nodeId: 2 } }),
      "job-1",
    ]);
  });

  it.each([
    ["a version that is not current", { ...BODY, mapVersion: 2 }, 409, "map-not-current"],
    ["an unknown robot model", { ...BODY, robotModel: "NOPE" }, 422, "unknown-robot-model"],
    ["a start node not in the version", { ...BODY, start: { nodeId: 9 } }, 422, "unknown-node"],
    ["an end node not in the version", { ...BODY, end: { nodeId: 9 } }, 422, "unknown-node"],
    [
      "a duplicate stop",
      { ...BODY, stops: [{ poiId: POI_A }, { poiId: POI_A }] },
      422,
      "duplicate-stop",
    ],
    [
      "a POI not placed in the version",
      { ...BODY, stops: [{ poiId: POI_A }, { poiId: "70000000-0000-4000-8000-0000000000ff" }] },
      422,
      "poi-not-in-version",
    ],
  ] as const)("refuses %s", async (_name, body, status, slug) => {
    const { post, index } = await start();
    const res = await post(body);
    expect(res.statusCode).toBe(status);
    expect(res.json<{ type: string }>().type).toBe(typeOf(slug));
    expect(index("UPDATE app.route_plans")).toBe(-1);
    expect(index("app.job_enqueue")).toBe(-1);
  });

  const locked = (extra: Record<string, unknown>) => ({
    ...BODY,
    start: { nodeId: 0 },
    stops: [{ poiId: POI_A }, { poiId: POI_B, locked: true, ...extra }],
  });

  it.each([
    [
      "a via-point on an unlocked leg",
      { ...BODY, stops: [{ poiId: POI_A, via: [5] }] },
      "via-without-lock",
    ],
    [
      "pairs together with locks",
      { ...locked({}), order: { kind: "partial", pairs: [[POI_A, POI_B]] } },
      "pairs-with-locks",
    ],
    ["a via-point not in the version", locked({ via: [9] }), "unknown-node"],
    ["a via-point equal to its leg's end", locked({ via: [2] }), "invalid-via"],
    ["a via-point equal to its leg's start", locked({ via: [1] }), "invalid-via"],
    [
      "a first-leg via-point without the start",
      { ...BODY, stops: [{ poiId: POI_A, locked: true, via: [5] }] },
      "invalid-via",
    ],
  ] as const)("refuses %s (F-17b TP §6)", async (_name, body, slug) => {
    const { post, index } = await start();
    const res = await post(body);
    expect(res.statusCode).toBe(422);
    expect(res.json<{ type: string }>().type).toBe(typeOf(slug));
    expect(index("app.job_enqueue")).toBe(-1);
  });

  it("accepts a locked request with via-points", async () => {
    const { post } = await start();
    const res = await post({
      ...locked({ via: [5, 6] }),
      end: { nodeId: 0, locked: true, via: [6] },
    });
    expect(res.statusCode).toBe(202);
  });

  it("refuses a request on a site with no map as map-not-current", async () => {
    const { post, headers } = await start();
    const res = await post(BODY, headers([{ role: "operator", siteId: OTHER_SITE }]), OTHER_SITE);
    expect(res.statusCode).toBe(409);
    expect(res.json<{ type: string }>().type).toBe(typeOf("map-not-current"));
  });

  it.each([
    ["the person's 6 requests in a minute", { recent: 6 }, "too-many-pending-plans"],
    ["the tenant's cap", { tenantDepth: 6 }, "too-many-pending-plans"],
    ["the install's cap", { installDepth: 10 }, "planning-busy"],
  ] as const)("answers 429 with Retry-After 10 at %s, without enqueueing", async (_n, w, slug) => {
    const { post, index } = await start(w);
    const res = await post(BODY);
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("10");
    expect(res.json<{ type: string }>().type).toBe(typeOf(slug));
    expect(index("app.job_enqueue")).toBe(-1);
  });

  it("passes one below each cap", async () => {
    const { post } = await start({ recent: 5, tenantDepth: 5, installDepth: 9 });
    expect((await post(BODY)).statusCode).toBe(202);
  });

  it.each([
    ["no stops", { ...BODY, stops: [] }],
    ["201 stops", { ...BODY, stops: Array.from({ length: 201 }, () => ({ poiId: POI_A })) }],
    ["an unknown order kind", { ...BODY, order: { kind: "any" } }],
    ["an extra field", { ...BODY, colour: "red" }],
    ["a POI id that is not a uuid", { ...BODY, stops: [{ poiId: "pump" }] }],
  ])("answers 400 for %s", async (_name, body) => {
    const { post } = await start();
    const res = await post(body);
    expect(res.statusCode).toBe(400);
  });

  it("lets tenant admins, site managers and operators plan; refuses analysts and viewers", async () => {
    const { post, headers } = await start();
    for (const role of ["tenant_admin", "site_manager", "operator"] as const) {
      expect((await post(BODY, headers([{ role, siteId: SITE }]))).statusCode, role).toBe(202);
    }
    for (const role of ["analyst", "viewer"] as const) {
      expect((await post(BODY, headers([{ role, siteId: SITE }]))).statusCode, role).toBe(403);
    }
  });

  it("limits one session to 5 requests per 10 s", async () => {
    const { post } = await start();
    const codes: number[] = [];
    for (let i = 0; i < 6; i += 1) codes.push((await post(BODY)).statusCode);
    expect(codes).toEqual([202, 202, 202, 202, 202, 429]);
  });
});

describe("GET …/route-plans/:planId", () => {
  it("answers the plan with its requester's name", async () => {
    const { get } = await start();
    const res = await get(PLAN);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      id: PLAN,
      siteId: SITE,
      mapId: MAP,
      versionId: VERSION,
      robotModel: "GO2-W",
      state: "infeasible",
      reason: "no_home",
      detail: null,
      request: BODY,
      result: { outcome: "infeasible", stops: [] },
      requestedBy: { personId: "8d000000-0000-4000-8000-000000000001", name: "Person (synthetic)" },
      requestedAt: NOW.toISOString(),
      finishedAt: NOW.toISOString(),
    });
  });

  it("answers engine_outdated for a locked plan whose result lacks engine.chains (F-17b)", async () => {
    const request = { ...BODY, stops: [{ poiId: POI_A }, { poiId: POI_B, locked: true }] };
    const result = { outcome: "ok", stops: [], engine: { version: 1 } };
    const { get } = await start({ plan: { state: "ok", reason: null, request, result } });
    expect((await get(PLAN)).json()).toMatchObject({
      state: "failed",
      reason: "engine_outdated",
      result: null,
    });
  });

  it("keeps a finished plan with engine.chains, and a failed plan's own reason", async () => {
    const request = { ...BODY, stops: [{ poiId: POI_A }, { poiId: POI_B, locked: true }] };
    const ok = { outcome: "ok", stops: [], engine: { version: 1, chains: true } };
    const fresh = await start({ plan: { state: "ok", reason: null, request, result: ok } });
    expect((await fresh.get(PLAN)).json()).toMatchObject({ state: "ok", reason: null });
    await app?.close();
    const failed = await start({
      plan: { state: "failed", reason: "timeout", request, result: null },
    });
    expect((await failed.get(PLAN)).json()).toMatchObject({ state: "failed", reason: "timeout" });
  });

  it("answers 404 for a plan the site does not have and 403 for a viewer", async () => {
    const { get, headers } = await start();
    expect((await get("d0000000-0000-4000-8000-0000000000ff")).statusCode).toBe(404);
    expect((await get(PLAN, headers([{ role: "viewer", siteId: SITE }]))).statusCode).toBe(403);
  });
});
