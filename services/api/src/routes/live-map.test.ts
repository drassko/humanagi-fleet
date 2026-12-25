// Synthetic test data: tenants, sites, robots, Maps and positions are not real
// (CLAUDE.md §5.2).
/**
 * The F-14a positions read over the in-memory database (plan item 31): the
 * request schema, `too-many-robots` and `unknown-map`, the access check, the
 * response's shape, and the placing and rounding of `latestOf` and `pointsOf`.
 * The same SQL against PostgreSQL is in test/db/live-map.int.test.ts.
 */
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type { Grant } from "@humanagi/shared/access";
import { MemoryLiveBus } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { PositionPointRow, PositionRobotRow } from "../db/live-map.js";
import { PROBLEM_TYPES } from "../plugins/problem.js";
import { buildServer } from "../server.js";
import { FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";
import { latestOf, pointsOf } from "./live-map.js";

const SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const OTHER_SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";
const MAP = "4a000000-0000-4000-8000-000000000001";
const OLD_MAP = "4a000000-0000-4000-8000-000000000002";
const ROBOT = "7b000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-23T10:00:00Z");
const FROM_MS = NOW.getTime() - 3_600_000;
/** Version 1 of OLD_MAP, then the re-map to MAP at 08:00. */
const PERIODS = [
  { number: 1, mapId: OLD_MAP, currentFrom: Date.parse("2026-12-20T08:00:00Z") },
  { number: 2, mapId: MAP, currentFrom: Date.parse("2026-12-23T08:00:00Z") },
];

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start() {
  const db = new FakeDb();
  const queries: { text: string; params: unknown[] }[] = [];
  db.onQuery = (text, params) => {
    queries.push({ text, params });
    if (text.includes("app.current_grants()")) return undefined;
    if (text.includes("FROM app.sites WHERE id")) return params[0] === SITE ? [{ x: 1 }] : [];
    if (text.includes("FROM app.maps WHERE id = $1 AND site_id = $2"))
      return params[0] === MAP && params[1] === SITE ? [{ x: 1 }] : [];
    if (text.includes("SELECT now() AS now")) return [{ now: NOW }];
    if (text.includes("FROM app.site_map_periods")) {
      return PERIODS.map((p) => ({
        number: p.number,
        map_id: p.mapId,
        current_from: new Date(p.currentFrom),
      }));
    }
    if (text.includes("JOIN app.robot_models m")) {
      return [
        {
          robot_id: ROBOT,
          max_speed_mps: "1.5",
          at: new Date("2026-12-23T09:59:58Z"),
          frame: "map",
          x_m: 1.004,
          y_m: 2.006,
          heading_rad: 0.5,
          map_version: "2",
          confidence: 0.9,
        },
      ];
    }
    if (text.includes("time_bucket")) {
      return [
        {
          robot_id: ROBOT,
          time: new Date("2026-12-23T09:30:00Z"),
          frame: "map",
          x_m: 1,
          y_m: 2,
          heading_rad: null,
          map_version: "0",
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
  });
  await app.ready();
  const headers = (grants: Grant[]) =>
    fakeTenantSession(db, { tenantId, grants, now: NOW }).headers;
  const viewer = headers([{ role: "viewer", siteId: SITE }]);
  const get = (query: string, as: Record<string, string> = viewer, site = SITE) =>
    (app as FastifyInstance).inject({
      method: "GET",
      url: `/v1/sites/${site}/live-map/positions?${query}`,
      headers: as,
    });
  return { get, headers, queries };
}

const robotsParam = (n: number) =>
  Array.from({ length: n }, (_, i) => `7b000000-0000-4000-8000-${String(i).padStart(12, "0")}`);

describe("GET …/live-map/positions", () => {
  it("answers the newest position and the hour's points on the Map asked for", async () => {
    const { get } = await start();
    const res = await get(`mapId=${MAP}&robots=${ROBOT}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      serverTime: NOW.toISOString(),
      from: new Date(FROM_MS).toISOString(),
      robots: [
        {
          robotId: ROBOT,
          topSpeedMps: 1.5,
          latest: {
            at: "2026-12-23T09:59:58.000Z",
            frame: "map",
            x: 1,
            y: 2.01,
            heading: 0.5,
            confidence: 0.9,
            mapVersion: 2,
            basis: "reported",
            onMap: true,
          },
          points: { t: [1800], x: [1], y: [2], h: [null] },
        },
      ],
    });
  });

  it("passes each robot once, lower-cased", async () => {
    const { get, queries } = await start();
    await get(`mapId=${MAP}&robots=${ROBOT.toUpperCase()},${ROBOT}`);
    const q = queries.find((x) => x.text.includes("JOIN app.robot_models m"));
    expect(q?.params[1]).toEqual([ROBOT]);
  });

  it("refuses more than 50 robots with too-many-robots, and takes 50", async () => {
    const { get } = await start();
    const over = await get(`mapId=${MAP}&robots=${robotsParam(51).join(",")}`);
    expect(over.statusCode).toBe(400);
    expect(over.json()).toMatchObject({ type: PROBLEM_TYPES["too-many-robots"].type });
    expect((await get(`mapId=${MAP}&robots=${robotsParam(50).join(",")}`)).statusCode).toBe(200);
  });

  it("refuses a Map the site does not have with unknown-map", async () => {
    const { get } = await start();
    const res = await get(`mapId=${OLD_MAP.replace("0002", "0009")}&robots=${ROBOT}`);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["unknown-map"].type });
  });

  it("validates the query: robots required, uuids only, no other parameters", async () => {
    const { get } = await start();
    for (const q of [
      `mapId=${MAP}`,
      `robots=${ROBOT}`,
      `mapId=${MAP}&robots=`,
      `mapId=${MAP}&robots=${ROBOT},`,
      `mapId=${MAP}&robots=not-a-uuid`,
      `mapId=${MAP}&robots=${ROBOT}&limit=5`,
    ]) {
      const res = await get(q);
      expect(res.statusCode, q).toBe(400);
      expect(res.json<{ type: string }>().type, q).toBe(PROBLEM_TYPES.validation.type);
    }
  });

  it("refuses a person without fleet.view at the site", async () => {
    const { get, headers } = await start();
    const elsewhere = headers([{ role: "viewer", siteId: OTHER_SITE }]);
    expect((await get(`mapId=${MAP}&robots=${ROBOT}`, elsewhere)).statusCode).toBe(403);
  });
});

describe("latestOf and pointsOf (Technical Plan §5, §6)", () => {
  const row = (r: Partial<PositionRobotRow>): PositionRobotRow => ({
    robot_id: ROBOT,
    max_speed_mps: null,
    at: new Date("2026-12-23T09:00:00Z"),
    frame: "map",
    x_m: 1,
    y_m: 2,
    heading_rad: 0.25,
    map_version: "0",
    confidence: 0.4,
    ...r,
  });

  it("is null without a sample", () => {
    expect(latestOf(row({ at: null, frame: null }), PERIODS, MAP)).toBeNull();
  });

  it("assumes the Map current at the time when the robot reports none", () => {
    expect(latestOf(row({}), PERIODS, MAP)).toMatchObject({
      basis: "assumed",
      mapVersion: 0,
      onMap: true,
    });
  });

  it("gives replaced_map with the Map's id for a position on another Map", () => {
    const out = latestOf(row({ at: new Date("2026-12-23T07:00:00Z") }), PERIODS, MAP);
    expect(out).toMatchObject({
      basis: "assumed",
      onMap: false,
      reason: "replaced_map",
      reasonMapId: OLD_MAP,
    });
  });

  it("gives the rule's reasons, not_localized and gps", () => {
    expect(latestOf(row({ map_version: "7" }), PERIODS, MAP)).toMatchObject({
      basis: null,
      onMap: false,
      reason: "unknown_version",
    });
    expect(latestOf(row({ at: new Date("2026-12-19T00:00:00Z") }), PERIODS, MAP)).toMatchObject({
      reason: "before_first_map",
    });
    expect(latestOf(row({ frame: "unknown", x_m: null, y_m: null }), PERIODS, MAP)).toMatchObject({
      frame: "unknown",
      x: null,
      y: null,
      reason: "not_localized",
    });
    expect(latestOf(row({ frame: "geo", x_m: null, y_m: null }), PERIODS, MAP)).toMatchObject({
      reason: "gps",
    });
  });

  it("keeps the points on the Map, columnar, rounded, in seconds from `from`", () => {
    const p = (iso: string, x: number, v: string, h: number | null = 0.123): PositionPointRow => ({
      robot_id: ROBOT,
      time: new Date(iso),
      frame: "map",
      x_m: x,
      y_m: -x,
      heading_rad: h,
      map_version: v,
    });
    expect(
      pointsOf(
        [
          p("2026-12-23T09:00:00.400Z", 1.23456, "2"),
          p("2026-12-23T09:00:02.600Z", 2.005, "0", null),
          p("2026-12-23T09:00:04Z", 3, "1"),
          p("2026-12-23T09:00:06Z", 4, "9"),
        ],
        PERIODS,
        MAP,
        FROM_MS,
      ),
    ).toEqual({ t: [0, 3], x: [1.23, 2.01], y: [-1.23, -2], h: [0.12, null] });
  });
});
