// Synthetic test data: tenants, sites, versions and the three-node graph are not real
// (CLAUDE.md §5.2). The site A and C tables and golden legs come from the reduced sample maps
// in packages/shared/fixtures/maps (their SOURCE.md files record where they come from).
/**
 * F-16 leg lookups (plan item 20): the TypeScript walk over the committed
 * `tables-site-{a,c}.bin` equals the Python engine's golden legs; the route's
 * answers for missing, stale, too-large, failed and undecodable tables; unknown
 * nodes, robot models and versions; the access check; the cache; and the time
 * a lookup takes.
 */
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { deflateSync } from "node:zlib";
import { createLogger } from "@humanagi/shared";
import type { Grant } from "@humanagi/shared/access";
import { MemoryLiveBus } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import { validateRouteLeg, type RouteLeg } from "@humanagi/shared/routes";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodeTables,
  legOf,
  legVia,
  TablesCache,
  walkStored,
  type Tables,
} from "../db/route-tables.js";
import { PROBLEM_TYPES } from "../plugins/problem.js";
import { buildServer } from "../server.js";
import { FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";

const FIXTURES = new URL("../../../../packages/shared/fixtures/routes/", import.meta.url);
const SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const OTHER_SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";
const VERSION = "4b000000-0000-4000-8000-000000000001";
const BUILT = new Date("2026-12-27T10:00:00Z");
const NOW = new Date("2026-12-27T12:00:00Z");

function bin(site: string): Buffer {
  return readFileSync(new URL(`tables-site-${site}.bin`, FIXTURES));
}

function golden(site: string): Record<string, RouteLeg> {
  const raw = readFileSync(new URL(`golden-legs-site-${site}.json`, FIXTURES), "utf8");
  return (JSON.parse(raw) as { legs: Record<string, RouteLeg> }).legs;
}

/** F-17b: the Python engine's joined legs (from, via, to). */
function goldenJoined(site: string): { from: number; via: number[]; to: number; leg: RouteLeg }[] {
  const raw = readFileSync(new URL(`golden-legs-site-${site}.json`, FIXTURES), "utf8");
  return (JSON.parse(raw) as { joined: ReturnType<typeof goldenJoined> }).joined;
}

/**
 * Equal, with numbers within 1e-3: the blob stores hop values as float32 and
 * the Python engine rounds float64 values to three places.
 */
function expectClose(actual: unknown, expected: unknown, path = "leg"): void {
  if (typeof expected === "number") {
    expect(typeof actual, path).toBe("number");
    expect(Math.abs((actual as number) - expected), path).toBeLessThanOrEqual(1.0001e-3);
    return;
  }
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), path).toBe(true);
    expect((actual as unknown[]).length, path).toBe(expected.length);
    expected.forEach((e, i) => expectClose((actual as unknown[])[i], e, `${path}[${i}]`));
    return;
  }
  if (expected !== null && typeof expected === "object") {
    expect(Object.keys(actual as object).sort(), path).toEqual(Object.keys(expected).sort());
    for (const [k, v] of Object.entries(expected)) {
      expectClose((actual as Record<string, unknown>)[k], v, `${path}.${k}`);
    }
    return;
  }
  expect(actual, path).toEqual(expected);
}

/** Blob format 1 for a small graph: arcs as [a, b, length, speed, source, blind, oneWay, time]. */
function blob(
  ids: number[],
  next: number[][],
  bfs: number[][],
  arcs: [number, number, number, number, number, number, number, number][],
  navigateOverheadS = 0,
  format = 1,
): Buffer {
  const n = ids.length;
  const body = Buffer.alloc(28 + 4 * n + 12 * n * n + 24 * arcs.length);
  body.write("HFRT", 0, "latin1");
  body.writeUInt16LE(format, 4);
  body.writeUInt32LE(n, 8);
  body.writeUInt32LE(arcs.length, 12);
  body.writeFloatLE(0, 16);
  body.writeFloatLE(navigateOverheadS, 20);
  body.writeFloatLE(2, 24);
  let off = 28;
  for (const id of ids) off = body.writeInt32LE(id, off);
  off += 8 * n * n; // cost and time: a lookup reads neither
  for (const row of next) for (const v of row) off = body.writeInt16LE(v, off);
  for (const row of bfs) for (const v of row) off = body.writeInt16LE(v, off);
  for (const [a, b, len, speed, source, blind, oneWay, time] of arcs) {
    body.writeInt32LE(a, off);
    body.writeInt32LE(b, off + 4);
    body.writeFloatLE(len, off + 8);
    body.writeFloatLE(speed, off + 12);
    body.writeUInt8(source, off + 16);
    body.writeUInt8(blind, off + 17);
    body.writeUInt8(oneWay, off + 18);
    body.writeFloatLE(time, off + 20);
    off += 24;
  }
  return deflateSync(body);
}

/** Nodes 10 → 11 → 12 in a line: 10–11 blind both ways, 11 → 12 one-way. */
const LINE = blob(
  [10, 11, 12],
  [
    [-1, 1, 1],
    [0, -1, 2],
    [-1, -1, -1],
  ],
  [
    [-1, 0, 1],
    [1, -1, 1],
    [1, 2, -1],
  ],
  [
    [10, 11, 2, 0.5, 1, 1, 0, 4],
    [11, 10, 2, 0.5, 1, 1, 0, 4],
    [11, 12, 3, 1, 0, 0, 1, 3],
  ],
);

describe("the leg walk", () => {
  it.each(["a", "c"])("equals the Python engine's golden legs on site %s", (site) => {
    const tables = decodeTables(bin(site));
    expect(tables).not.toBeNull();
    const legs = golden(site);
    expect(Object.keys(legs).length).toBeGreaterThan(200);
    for (const [key, want] of Object.entries(legs)) {
      const [a, b] = key.split(">").map(Number) as [number, number];
      const got = legOf(tables as Tables, a, b);
      expectClose(got, want, `site ${site} ${key}`);
      expect(validateRouteLeg(got), key).toBe(true);
    }
  });

  it.each(["a", "c"])("equals the Python engine's joined legs on site %s (F-17b)", (site) => {
    const tables = decodeTables(bin(site)) as Tables;
    const cases = goldenJoined(site);
    expect(cases.length).toBeGreaterThan(40);
    // Site A has nodes the start cannot reach, so its cases include an unreachable via.
    if (site === "a") expect(cases.some((c) => c.leg.reason === "unreachable")).toBe(true);
    for (const c of cases) {
      const key = `${c.from}>${c.via.join(",")}>${c.to}`;
      const got = legVia(tables, c.from, c.via, c.to);
      expectClose(got, c.leg, `site ${site} ${key}`);
      expect(validateRouteLeg(got), key).toBe(true);
    }
  });

  it("names blind hops and one-way edges as the Python engine does", () => {
    const tables = decodeTables(LINE) as Tables;
    const leg = legOf(tables, 10, 12);
    expect(leg.nodes).toEqual([10, 11, 12]);
    expect(leg.hops.map((h) => [h.a, h.b, h.blind, h.speedSource])).toEqual([
      [10, 11, true, "assumed"],
      [11, 12, false, "edge_setting"],
    ]);
    expect(leg.lengthM).toBe(5);
    expect(leg.timeS).toBe(7);
    expect(leg.warnings).toEqual([
      {
        code: "blind_edges",
        objects: { a: 10, b: 11 },
        message: "Hop 10 → 11 is blind: obstacle avoidance off",
      },
      {
        code: "one_way_guidance",
        objects: { a: 11, b: 12 },
        message:
          "Hop 11 → 12 uses one-way edge 11 → 12: kept on the planned path, not during the robot's own recovery",
      },
    ]);
    expect(validateRouteLeg(leg)).toBe(true);
  });

  it("answers an unreachable pair with no nodes and the reason", () => {
    const leg = legOf(decodeTables(LINE) as Tables, 12, 10);
    expect(leg).toMatchObject({ nodes: [], anchors: [], hops: [], reason: "unreachable" });
    expect(validateRouteLeg(leg)).toBe(true);
  });

  it("counts navigate overhead per anchor and drops the turns caveat when it is set", () => {
    const withOverhead = blob(
      [10, 11, 12],
      [
        [-1, 1, 1],
        [0, -1, 2],
        [-1, -1, -1],
      ],
      [
        [-1, 0, 1],
        [1, -1, 1],
        [1, 2, -1],
      ],
      [
        [10, 11, 2, 0.5, 1, 0, 0, 4],
        [11, 10, 2, 0.5, 1, 0, 0, 4],
        [11, 12, 3, 1, 0, 0, 1, 3],
      ],
      1.5,
    );
    const leg = legOf(decodeTables(withOverhead) as Tables, 10, 12);
    expect(leg.anchors).toEqual([12]);
    expect(leg.timeS).toBe(8.5);
    expect(leg.caveats).not.toContain("navigate_turns_not_estimated");
  });

  it("refuses a format it does not know, a short body and bytes that are not zlib", () => {
    const fmt2 = blob([10], [[-1]], [[-1]], [], 0, 2);
    expect(decodeTables(fmt2)).toBeNull();
    expect(decodeTables(deflateSync(Buffer.from("HFRT")))).toBeNull();
    expect(decodeTables(Buffer.from("not zlib"))).toBeNull();
  });
});

describe("the stored-leg walk (F-17a TP §3)", () => {
  it.each(["a", "c"])("gives legOf's hops, anchors, length and time on site %s", (site) => {
    const tables = decodeTables(bin(site)) as Tables;
    for (const [key] of Object.entries(golden(site))) {
      const [a, b] = key.split(">").map(Number) as [number, number];
      const leg = legOf(tables, a, b);
      if (leg.nodes.length === 0) continue;
      const walk = walkStored(tables, leg.nodes);
      expect(walk.ok, key).toBe(true);
      if (!walk.ok) continue;
      expect(walk.hops, key).toEqual(leg.hops);
      expect(walk.anchors, key).toEqual(leg.anchors);
      expect(walk.lengthM, key).toBe(leg.lengthM);
      expect(walk.timeS, key).toBe(leg.timeS);
    }
  });

  it("names the first missing arc, and a reversed one-way arc is missing", () => {
    const tables = decodeTables(LINE) as Tables;
    expect(walkStored(tables, [10, 11, 12])).toMatchObject({ ok: true });
    expect(walkStored(tables, [12, 11, 10])).toEqual({ ok: false, missing: { a: 12, b: 11 } });
    expect(walkStored(tables, [10, 99])).toEqual({ ok: false, missing: { a: 10, b: 99 } });
  });
});

describe("the tables cache", () => {
  const tables = (bytes: number) => ({ ...(decodeTables(LINE) as Tables), bytes });

  it("keys by tenant, version and engine version", () => {
    expect(TablesCache.key("t1", "v1", 1)).not.toBe(TablesCache.key("t2", "v1", 1));
    expect(TablesCache.key("t1", "v1", 1)).not.toBe(TablesCache.key("t1", "v2", 1));
    expect(TablesCache.key("t1", "v1", 1)).not.toBe(TablesCache.key("t1", "v1", 2));
  });

  it("evicts the least recently used past its bound and drops a rebuilt row", () => {
    const cache = new TablesCache(100);
    cache.set("a", "t0", tables(40));
    cache.set("b", "t0", tables(40));
    expect(cache.get("a", "t0")).toBeDefined(); // a is now the most recent
    cache.set("c", "t0", tables(40));
    expect(cache.get("b", "t0")).toBeUndefined();
    expect(cache.get("a", "t0")).toBeDefined();
    expect(cache.bytes).toBe(80);
    expect(cache.get("a", "t1")).toBeUndefined();
    expect(cache.size).toBe(1);
    cache.set("big", "t0", tables(101));
    expect(cache.get("big", "t0")).toBeUndefined();
  });
});

interface Row {
  engine_version: number;
  status: "ready" | "too_large" | "failed";
  built_at: Date;
  tables: Buffer | null;
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(row: Row | null) {
  const db = new FakeDb();
  const queries: { text: string; params: unknown[] }[] = [];
  db.onQuery = (text, params) => {
    queries.push({ text, params });
    if (text.includes("app.current_grants()")) return undefined;
    if (text.includes("FROM app.robot_models")) return [{ found: params[0] === "GO2-W" }];
    if (text.includes("LEFT JOIN app.route_travel_tables")) {
      if (params[0] !== SITE || params[1] !== 3) return [];
      return [
        {
          version_id: VERSION,
          engine_version: row?.engine_version ?? null,
          status: row?.status ?? null,
          built_at: row?.built_at ?? null,
        },
      ];
    }
    if (text.includes("SELECT tables FROM app.route_travel_tables")) {
      return [{ tables: row?.tables ?? null }];
    }
    if (text.includes("app.job_enqueue")) return [{ id: "job-1" }];
    return [];
  };
  const tenantId = db.addTenant("Tenant (synthetic)").tenantId;
  const cache = new TablesCache();
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    live: { bus: new MemoryLiveBus(encodeLiveEvent) },
    logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    now: () => NOW,
    routeLegs: { cache },
  });
  await app.ready();
  const headers = (grants: Grant[]) =>
    fakeTenantSession(db, { tenantId, grants, now: NOW }).headers;
  const operator = headers([{ role: "operator", siteId: SITE }]);
  const get = (query: string, as: Record<string, string> = operator, number = 3) =>
    (app as FastifyInstance).inject({
      method: "GET",
      url: `/v1/sites/${SITE}/map-versions/${number}/route-leg?${query}`,
      headers: as,
    });
  const enqueues = () => queries.filter((q) => q.text.includes("app.job_enqueue"));
  const blobReads = () => queries.filter((q) => q.text.includes("SELECT tables FROM"));
  return { get, headers, enqueues, blobReads, cache };
}

const READY_C: Row = { engine_version: 1, status: "ready", built_at: BUILT, tables: bin("c") };

describe("GET …/map-versions/:number/route-leg", () => {
  it("answers a leg from the stored tables, and the cache answers the next one", async () => {
    const { get, blobReads, enqueues, cache } = await start(READY_C);
    const want = golden("c");
    const key = Object.keys(want).find((k) => (want[k]?.anchorCount ?? 0) > 1) as string;
    const [a, b] = key.split(">");
    const res = await get(`from=${a}&to=${b}&robotModel=GO2-W`);
    expect(res.statusCode).toBe(200);
    expectClose(res.json(), want[key]);
    expect(validateRouteLeg(res.json())).toBe(true);
    expect(blobReads()).toHaveLength(1);
    expect(cache.size).toBe(1);
    expect((await get(`from=${b}&to=${a}`)).statusCode).toBe(200);
    expect(blobReads()).toHaveLength(1);
    expect(enqueues()).toHaveLength(0);
  });

  it.each([
    ["no row", null],
    ["a stale row", { ...READY_C, engine_version: 0 }],
    ["a blob format it does not know", { ...READY_C, tables: blob([0], [[-1]], [[-1]], [], 0, 9) }],
  ])("enqueues the build and answers 409 with Retry-After for %s", async (_name, row) => {
    const { get, enqueues } = await start(row);
    const res = await get("from=0&to=1");
    expect(res.statusCode).toBe(409);
    expect(res.headers["retry-after"]).toBe("5");
    expect(res.json<{ type: string }>().type).toBe(PROBLEM_TYPES["route-tables-pending"].type);
    const calls = enqueues();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params[0]).toBe("routes.tables");
    expect(JSON.parse(calls[0]?.params[1] as string)).toEqual({ versionId: VERSION });
    expect(JSON.parse(calls[0]?.params[2] as string)).toEqual({
      uniqueKey: `route-tables:${VERSION}`,
    });
  });

  it.each([
    ["too_large", "graph-too-large"],
    ["failed", "route-tables-failed"],
  ] as const)("answers a %s row with 422 %s", async (status, slug) => {
    const { get, enqueues } = await start({ ...READY_C, status, tables: null });
    const res = await get("from=0&to=1");
    expect(res.statusCode).toBe(422);
    expect(res.json<{ type: string }>().type).toBe(PROBLEM_TYPES[slug].type);
    expect(enqueues()).toHaveLength(0);
  });

  it("answers 422 unknown-node and unknown-robot-model", async () => {
    const { get } = await start(READY_C);
    const node = await get("from=0&to=99999");
    expect(node.statusCode).toBe(422);
    expect(node.json<{ type: string }>().type).toBe(PROBLEM_TYPES["unknown-node"].type);
    const model = await get("from=0&to=1&robotModel=NOPE");
    expect(model.statusCode).toBe(422);
    expect(model.json<{ type: string }>().type).toBe(PROBLEM_TYPES["unknown-robot-model"].type);
  });

  it("answers a joined leg through repeated via parameters (F-17b TP §4)", async () => {
    const { get } = await start(READY_C);
    const c = goldenJoined("c").find((j) => j.via.length > 1 && j.leg.nodes.length > 0);
    expect(c).toBeDefined();
    const { from, via, to, leg } = c as NonNullable<typeof c>;
    const res = await get(`from=${from}&to=${to}&${via.map((v) => `via=${v}`).join("&")}`);
    expect(res.statusCode).toBe(200);
    expectClose(res.json(), leg);
  });

  it("answers unknown-node for an unknown via, invalid-via for a bad one, 400 for nine", async () => {
    const { get } = await start(READY_C);
    const unknown = await get("from=0&to=1&via=99999");
    expect(unknown.json<{ type: string }>().type).toBe(PROBLEM_TYPES["unknown-node"].type);
    const end = await get("from=0&to=1&via=1");
    expect(end.statusCode).toBe(422);
    expect(end.json<{ type: string; detail: string }>()).toMatchObject({
      type: PROBLEM_TYPES["invalid-via"].type,
      detail: "Via-point node 1 is an end of its own leg.",
    });
    const nine = await get(
      `from=0&to=1&${[2, 3, 4, 5, 6, 7, 8, 9, 10].map((v) => `via=${v}`).join("&")}`,
    );
    expect(nine.statusCode).toBe(400);
  });

  it("answers an unreachable pair with 200, no nodes and the reason", async () => {
    const { get } = await start({ ...READY_C, tables: bin("a") });
    const res = await get("from=121&to=126");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ nodes: [], reason: "unreachable" });
  });

  it("answers 404 for a version the site does not have and 400 without from or to", async () => {
    const { get } = await start(READY_C);
    expect((await get("from=0&to=1", undefined, 4)).statusCode).toBe(404);
    expect((await get("from=0")).statusCode).toBe(400);
    expect((await get("from=-1&to=1")).statusCode).toBe(400);
  });

  it("refuses viewers and another site's operator", async () => {
    const { get, headers } = await start(READY_C);
    expect((await get("from=0&to=1", headers([{ role: "viewer", siteId: SITE }]))).statusCode).toBe(
      403,
    );
    expect(
      (await get("from=0&to=1", headers([{ role: "operator", siteId: OTHER_SITE }]))).statusCode,
    ).toBe(403);
  });

  it("answers a lookup in under 50 ms (median of 50, site A, cache warm)", async () => {
    const { get } = await start({ ...READY_C, tables: bin("a") });
    expect((await get("from=0&to=1")).statusCode).toBe(200);
    const times: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      const t0 = performance.now();
      const res = await get(`from=${i % 40}&to=${(i * 7) % 120}`);
      times.push(performance.now() - t0);
      expect([200, 422]).toContain(res.statusCode);
    }
    times.sort((x, y) => x - y);
    expect(times[25]).toBeLessThan(50);
  });
});
