// Synthetic test data: tenants, sites, robots, Maps, positions, state rows,
// events and commands are not real (CLAUDE.md §5.2).
/**
 * The F-14b history reads over the in-memory database (plan item 5): the
 * checks and their problems, the access check, the response's shape, the site
 * scope of events and commands, and the log line. The same SQL against
 * PostgreSQL is in test/db/history.int.test.ts.
 */
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type { Grant } from "@humanagi/shared/access";
import { MemoryLiveBus } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { PROBLEM_TYPES } from "../plugins/problem.js";
import { buildServer } from "../server.js";
import { FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";

const SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const OTHER_SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";
const MAP = "4a000000-0000-4000-8000-000000000001";
const ROBOT = "7b000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-25T12:00:00Z");
const FROM = new Date("2026-12-25T10:00:00Z");
const TO = new Date("2026-12-25T11:00:00Z");
const at = (s: number) => new Date(FROM.getTime() + s * 1000);

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(opts: { noMap?: boolean } = {}) {
  const db = new FakeDb();
  const lines: Record<string, unknown>[] = [];
  db.onQuery = (text, params) => {
    if (text.includes("app.current_grants()")) return undefined;
    if (text.includes("FROM app.sites WHERE id")) return params[0] === SITE ? [{ x: 1 }] : [];
    if (text.includes("SELECT now() AS now")) return [{ now: NOW }];
    if (text.includes("FROM app.site_map_periods")) {
      return opts.noMap
        ? []
        : [{ number: 1, map_id: MAP, current_from: new Date("2026-12-20T08:00:00Z") }];
    }
    if (text.includes("JOIN app.robot_models m")) {
      return [
        {
          robot_id: ROBOT,
          max_speed_mps: "1.5",
          at: at(100),
          frame: "map",
          x_m: 1,
          y_m: 2,
          heading_rad: 0,
          map_version: "0",
          confidence: 0.9,
        },
      ];
    }
    if (text.includes("time_bucket")) {
      // Standing at (1, 2) from 10 s to 70 s: a 60 s stop.
      return [10, 20, 30, 40, 50, 60, 70].map((s) => ({
        robot_id: ROBOT,
        time: at(s),
        frame: "map",
        x_m: 1.004,
        y_m: 2,
        heading_rad: 0.123,
        map_version: "0",
      }));
    }
    if (text.includes("FROM app.robot_state_changes")) {
      // At this site until 1,800 s, then at another site.
      return [
        {
          robot_id: ROBOT,
          time: at(-60),
          site_id: SITE,
          gap_before: false,
          connected: true,
          activity: "navigating",
          paused: false,
          error_reason: null,
          error_message: null,
          run_id: "r1",
          mission_name: "Route A",
        },
        {
          robot_id: ROBOT,
          time: at(1800),
          site_id: OTHER_SITE,
          gap_before: false,
          connected: true,
          activity: "navigating",
          paused: false,
          error_reason: null,
          error_message: null,
          run_id: "r1",
          mission_name: "Route A",
        },
      ];
    }
    if (text.includes("FROM app.robot_events")) {
      return [
        {
          robot_id: ROBOT,
          time: at(30),
          received_at: at(30),
          received_seq: "5",
          from_previous_boot: false,
          gap_before: true,
          type: "waypoint_reached",
          run_id: "r1",
          node_id: 4,
          node_name: "node 4",
          reason: null,
        },
      ];
    }
    if (text.includes("FROM app.commands")) {
      return [
        {
          robot_id: ROBOT,
          created_at: at(40),
          verb: "pause",
          state: "completed",
          answered_at: at(41),
          reject_reason: null,
        },
        // At the other site: dropped by the scope rule.
        {
          robot_id: ROBOT,
          created_at: at(2000),
          verb: "resume",
          state: "completed",
          answered_at: at(2001),
          reject_reason: null,
        },
      ];
    }
    if (text.includes("FROM app.maps WHERE site_id")) return [{ id: MAP, name: "Hall" }];
    if (text.includes("FROM unnest") && text.includes("telemetry_samples")) {
      return [
        {
          robot_id: ROBOT,
          time: at(95),
          frame: "map",
          x_m: 1,
          y_m: 2,
          heading_rad: 0,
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
    logger: createLogger(
      "api",
      new Writable({
        write: (chunk: Buffer, _e, cb) => {
          for (const l of chunk.toString().split("\n"))
            if (l.startsWith("{")) lines.push(JSON.parse(l) as Record<string, unknown>);
          cb();
        },
      }),
    ),
    now: () => NOW,
  });
  await app.ready();
  const headers = (grants: Grant[]) =>
    fakeTenantSession(db, { tenantId, grants, now: NOW }).headers;
  const viewer = headers([{ role: "viewer", siteId: SITE }]);
  const get = (path: string, query: string, as: Record<string, string> = viewer) =>
    (app as FastifyInstance).inject({
      method: "GET",
      url: `/v1/sites/${SITE}/${path}?${query}`,
      headers: as,
    });
  return { get, headers, lines };
}

const period = (from: Date, to: Date, robots = ROBOT) =>
  `from=${from.toISOString()}&to=${to.toISOString()}&robots=${robots}`;
const robotsParam = (n: number) =>
  Array.from(
    { length: n },
    (_, i) => `7b000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  ).join(",");

describe("GET …/history", () => {
  it("answers points, a stop, gaps and state spans; events and commands from /history/events", async () => {
    const { get } = await start();
    const res = await get("history", period(FROM, TO));
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      bucketSeconds: number;
      maps: unknown[];
      eventTypes: string[];
      robots: {
        points: { t: number[]; x: number[] };
        stops: { from: number; to: number }[];
        gaps: { kind: string }[];
        states: { kind: string; from: number; to: number }[];
        events: { t: number[]; type: number[] };
        eventGaps: unknown[];
        commands: { verb: string }[];
      }[];
    }>();
    expect(body.bucketSeconds).toBe(2);
    expect(body.maps).toEqual([{ mapId: MAP, name: "Hall" }]);
    const robot = body.robots[0];
    expect(robot?.points.t).toEqual([10, 20, 30, 40, 50, 60, 70]);
    expect(robot?.points.x[0]).toBe(1);
    expect(robot?.stops).toEqual([expect.objectContaining({ from: 10, to: 70 })]);
    expect(robot?.gaps.some((g) => g.kind === "no_position")).toBe(true);
    expect(robot?.states.map((s) => [s.kind, s.from, s.to])).toEqual([
      ["state", 0, 1800],
      ["other_site", 1800, 3600],
    ]);
    // F14b-R4's fallback: events and commands are the second read's.
    expect(body.eventTypes).toEqual([]);
    expect(robot?.events.t).toEqual([]);
    expect(robot?.eventGaps).toEqual([]);
    expect(robot?.commands).toEqual([]);

    const second = await get("history/events", period(FROM, TO));
    expect(second.statusCode).toBe(200);
    const events = second.json<typeof body>();
    const r2 = events.robots[0];
    expect(r2?.points.t).toEqual([]);
    expect(r2?.stops).toEqual([]);
    expect(r2?.gaps).toEqual([]);
    expect(r2?.states).toEqual([]);
    expect(events.eventTypes[r2?.events.type[0] ?? -1]).toBe("waypoint_reached");
    expect(r2?.eventGaps).toEqual([{ from: 0, to: 30 }]);
    expect(r2?.commands.map((c) => c.verb)).toEqual(["pause"]);
  });

  it("checks the period and access on /history/events as on /history", async () => {
    const { get, headers, lines } = await start();
    const long = await get("history/events", period(new Date(NOW.getTime() - 13 * 3_600_000), NOW));
    expect(long.json()).toMatchObject({ type: PROBLEM_TYPES["period-too-long"].type });
    const elsewhere = headers([{ role: "viewer", siteId: OTHER_SITE }]);
    expect((await get("history/events", period(FROM, TO), elsewhere)).statusCode).toBe(403);
    await get("history/events", period(FROM, TO));
    expect(lines.find((l) => l["event"] === "history.events")).toMatchObject({ robotsReturned: 1 });
  });

  it("logs one history.read line", async () => {
    const { get, lines } = await start();
    await get("history", period(FROM, TO));
    expect(lines.find((l) => l["event"] === "history.read")).toMatchObject({
      robotsAsked: 1,
      robotsReturned: 1,
    });
  });

  it("refuses a period over 12 hours, out of range, and too many robots", async () => {
    const { get } = await start();
    const long = await get("history", period(new Date(NOW.getTime() - 13 * 3_600_000), NOW));
    expect(long.json()).toMatchObject({ type: PROBLEM_TYPES["period-too-long"].type, status: 400 });
    const ahead = await get(
      "history",
      period(new Date(NOW.getTime() - 3_600_000), new Date(NOW.getTime() + 120_000)),
    );
    expect(ahead.json()).toMatchObject({ type: PROBLEM_TYPES["period-out-of-range"].type });
    const old = await get(
      "history",
      period(
        new Date(NOW.getTime() - 91 * 86_400_000),
        new Date(NOW.getTime() - 91 * 86_400_000 + 3_600_000),
      ),
    );
    expect(old.json()).toMatchObject({ type: PROBLEM_TYPES["period-out-of-range"].type });
    const many = await get("history", period(FROM, TO, robotsParam(21)));
    expect(many.json()).toMatchObject({ type: PROBLEM_TYPES["too-many-robots"].type });
  });

  it("answers unknown-map when the site has no Map", async () => {
    const { get } = await start({ noMap: true });
    const res = await get("history", period(FROM, TO));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["unknown-map"].type });
  });

  it("refuses a person without fleet.view at the site", async () => {
    const { get, headers } = await start();
    const elsewhere = headers([{ role: "viewer", siteId: OTHER_SITE }]);
    expect((await get("history", period(FROM, TO), elsewhere)).statusCode).toBe(403);
  });
});

describe("GET …/history/at", () => {
  it("answers each robot's last sample at or before the moment, with its age", async () => {
    const { get } = await start();
    const res = await get("history/at", `t=${at(100).toISOString()}&robots=${ROBOT}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      robots: [
        { robotId: ROBOT, at: at(95).toISOString(), ageSeconds: 5, mapId: MAP, basis: "assumed" },
      ],
    });
  });

  it("refuses a moment out of range", async () => {
    const { get } = await start();
    const res = await get(
      "history/at",
      `t=${new Date(NOW.getTime() + 120_000).toISOString()}&robots=${ROBOT}`,
    );
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["period-out-of-range"].type });
  });
});
