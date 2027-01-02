// Synthetic test data: not real people, tenants, sites or robots (CLAUDE.md §5.2).
/**
 * The fleet read over the in-memory database (F-10 Technical Plan §3.1): the
 * site set from the grants, `siteId` and `robotId`, the bound, the row shape
 * and the 403. The same read against PostgreSQL is in test/db/fleet.int.test.ts.
 */
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import { MemoryLiveBus } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import type { Grant } from "@humanagi/shared/access";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../server.js";
import { FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";
import type { Static } from "typebox";
import { FLEET_LIMIT } from "./fleet.js";
import type { FleetSchema } from "./robot-schemas.js";

type Fleet = Static<typeof FleetSchema>;

const SITE_A = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const SITE_B = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";
const ROBOT = "0b000000-0000-4000-8000-000000000001";
const CMD = "c0000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-18T10:00:00Z");

let app: FastifyInstance;
let db: FakeDb;
let tenantId: string;
let sql: { text: string; params: unknown[] }[];
let robots: Record<string, unknown>[];

const SITES = [
  { id: SITE_A, name: "Plant A (synthetic)" },
  { id: SITE_B, name: "Plant B (synthetic)" },
];

/** A fleet row as fleetOf selects it. */
const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: ROBOT,
  name: "Q-01",
  site_id: SITE_A,
  role: "inspection",
  model_code: "A2-W",
  model_name: "A2-W (synthetic)",
  connected: true,
  online_until: new Date("2026-12-18T10:00:40Z"),
  connected_at: new Date("2026-12-18T09:00:00Z"),
  last_seen_at: new Date("2026-12-18T09:59:40Z"),
  activity: "inspecting",
  paused: false,
  run_id: "3f000000-0000-4000-8000-000000000001",
  manual_run: true,
  mission_result: null,
  error_id: null,
  error_since: null,
  error_reason: null,
  error_reset_required: null,
  battery_percent: 81,
  charging: false,
  link_type: "wifi",
  signal_percent: 70,
  supported_commands: [{ verb: "stop_request", effect: "halts_and_latches_error" }],
  allowed_commands: ["end_mission", "stop_request"],
  maintenance_reason: null,
  mission_name: "Route A",
  progress_reached: 4,
  progress_total: 9,
  progress_unit: "waypoint",
  state_changed_at: new Date("2026-12-18T09:59:50Z"),
  stop_id: null,
  stop_state: null,
  stop_issued_at: null,
  stop_expires_at: null,
  stop_issued_by: null,
  ...over,
});

beforeEach(async () => {
  db = new FakeDb();
  sql = [];
  robots = [row()];
  db.onQuery = (text, params) => {
    if (text.includes("app.current_grants()")) return undefined;
    sql.push({ text, params });
    if (text.includes("FROM app.sites")) {
      const [all, ids] = params as [boolean, string[]];
      return SITES.filter((s) => all || ids.includes(s.id));
    }
    if (text.includes("FROM app.robots r")) {
      const [siteIds, robotId, limit] = params as [string[], string | null, number];
      return robots
        .filter((r) => siteIds.includes(r.site_id as string))
        .filter((r) => robotId === null || r.id === robotId)
        .slice(0, limit);
    }
    if (text.includes("SELECT now()")) return [{ now: NOW }];
    return [];
  };
  tenantId = db.addTenant("Tenant (synthetic)").tenantId;
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    live: { bus: new MemoryLiveBus(encodeLiveEvent) },
    logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    now: () => NOW,
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

const get = (url: string, grants: Grant[]) =>
  app.inject({
    method: "GET",
    url,
    headers: fakeTenantSession(db, { tenantId, grants, now: NOW }).headers,
  });

const fleetQuery = () => sql.find((q) => q.text.includes("FROM app.robots r"));

describe("GET /v1/fleet", () => {
  it("answers every site for an all-sites grant, with the fleet row shape and the server time", async () => {
    const res = await get("/v1/fleet", [{ role: "viewer", siteId: null }]);
    expect(res.statusCode).toBe(200);
    const body = res.json<Fleet>();
    expect(body.serverTime).toBe(NOW.toISOString());
    expect(body.sites).toEqual(SITES);
    expect(body.truncated).toBe(false);
    expect(fleetQuery()?.params[0]).toEqual([SITE_A, SITE_B]);
    expect(body.robots).toEqual([
      {
        id: ROBOT,
        name: "Q-01",
        siteId: SITE_A,
        role: "inspection",
        model: { code: "A2-W", name: "A2-W (synthetic)" },
        connected: true,
        onlineUntil: "2026-12-18T10:00:40.000Z",
        connectedAt: "2026-12-18T09:00:00.000Z",
        stateChangedAt: "2026-12-18T09:59:50.000Z",
        supportedCommands: [{ verb: "stop_request", effect: "halts_and_latches_error" }],
        allowedCommands: ["end_mission", "stop_request"],
        errorReason: null,
        errorResetRequired: null,
        maintenanceReason: null,
        charging: false,
        missionName: "Route A",
        progress: { reached: 4, total: 9, unit: "waypoint" },
        lastSeenAt: "2026-12-18T09:59:40.000Z",
        activity: "inspecting",
        paused: false,
        runId: "3f000000-0000-4000-8000-000000000001",
        manualRun: true,
        errorId: null,
        errorSince: null,
        batteryPercent: 81,
        link: { type: "wifi", signalPercent: 70 },
        latestStop: null,
      },
    ]);
    // No position anywhere in the row.
    expect(JSON.stringify(body)).not.toMatch(/pose|"x"|latitude/);
  });

  it("answers only the granted sites for site grants", async () => {
    const res = await get("/v1/fleet", [{ role: "operator", siteId: SITE_B }]);
    expect(res.statusCode).toBe(200);
    expect(res.json<Fleet>().sites).toEqual([SITES[1]]);
    expect(fleetQuery()?.params[0]).toEqual([SITE_B]);
  });

  it("is refused with 403 for a person whose grants hold fleet.view nowhere", async () => {
    const res = await get("/v1/fleet", []);
    expect(res.statusCode).toBe(403);
    expect(fleetQuery()).toBeUndefined();
  });

  it("narrows to one granted site, and answers 404 for a site that is not", async () => {
    const one = await get(`/v1/fleet?siteId=${SITE_A}`, [{ role: "viewer", siteId: null }]);
    expect(one.statusCode).toBe(200);
    expect(fleetQuery()?.params[0]).toEqual([SITE_A]);
    const other = await get(`/v1/fleet?siteId=${SITE_B}`, [{ role: "viewer", siteId: SITE_A }]);
    expect(other.statusCode).toBe(404);
  });

  it("answers one robot's row with robotId, and 404 when it is not on a granted site", async () => {
    const one = await get(`/v1/fleet?robotId=${ROBOT}`, [{ role: "viewer", siteId: SITE_A }]);
    expect(one.statusCode).toBe(200);
    expect(one.json<Fleet>().robots).toHaveLength(1);
    expect(fleetQuery()?.params[1]).toBe(ROBOT);
    const none = await get(`/v1/fleet?robotId=${ROBOT}`, [{ role: "viewer", siteId: SITE_B }]);
    expect(none.statusCode).toBe(404);
  });

  it("reads a never-connected robot as not connected, and the latest stop with its issuer", async () => {
    robots = [
      row({
        connected: false,
        online_until: null,
        connected_at: null,
        last_seen_at: null,
        activity: null,
        supported_commands: null,
        allowed_commands: null,
        progress_reached: null,
        progress_total: null,
        progress_unit: null,
        stop_id: CMD,
        stop_state: "expired",
        stop_issued_at: new Date("2026-12-18T09:58:00Z"),
        stop_expires_at: new Date("2026-12-18T09:58:30Z"),
        stop_issued_by: null,
      }),
    ];
    const res = await get("/v1/fleet", [{ role: "viewer", siteId: null }]);
    const [r] = res.json<Fleet>().robots;
    expect(r).toMatchObject({
      connected: false,
      onlineUntil: null,
      supportedCommands: null,
      allowedCommands: null,
      progress: null,
      latestStop: {
        commandId: CMD,
        state: "expired",
        issuedAt: "2026-12-18T09:58:00.000Z",
        expiresAt: "2026-12-18T09:58:30.000Z",
        issuedBy: null,
      },
    });
  });

  it(`returns at most ${FLEET_LIMIT} robots and says it truncated`, async () => {
    robots = Array.from({ length: FLEET_LIMIT + 1 }, (_, i) =>
      row({
        id: `0b000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        name: `R-${String(i).padStart(4, "0")}`,
      }),
    );
    const res = await get("/v1/fleet", [{ role: "viewer", siteId: null }]);
    expect(res.statusCode).toBe(200);
    expect(fleetQuery()?.params[2]).toBe(FLEET_LIMIT + 1);
    expect(res.json<Fleet>().robots).toHaveLength(FLEET_LIMIT);
    expect(res.json<Fleet>().truncated).toBe(true);
  });
});
