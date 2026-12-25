// Telemetry in the database (F-08 §4, §9, build phase 4): robot-link inserts
// samples through writeTelemetry as its real login, one statement per tenant;
// a duplicate (robot, time) is ignored; api's tenant role reads them and cannot
// write; another tenant's robot is refused; the prune function is robot-link's.
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createCoreDb,
  openDedicatedClient,
  pruneTelemetry,
  writeTelemetry,
  type CoreDb,
  type DedicatedClient,
  type TelemetryRow,
} from "@humanagi/db";
import { createDb, type Db } from "../../src/db/index.js";
import {
  newRequestId,
  resetTenantTables,
  SEED,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";

let superuser: pg.Client;
let platform: pg.Client;
let api: Db;
let link: CoreDb;
let dedicated: DedicatedClient;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  api = createDb(dbConfig("humanagi_api"));
  link = createCoreDb(dbConfig("humanagi_robot_link"), {
    tenantRole: "humanagi_robot_link_rw",
    applicationName: "humanagi-robot-link-test",
    max: 2,
  });
  dedicated = openDedicatedClient(dbConfig("humanagi_robot_link"), {
    applicationName: "humanagi-robot-link-test-prune",
  });
});

afterAll(async () => {
  await dedicated.close();
  await link.close();
  await api.close();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, api);
});

// Synthetic samples (fixture policy: protocol values, no physics).
const T0 = new Date("2026-12-17T10:00:00.000Z");
const at = (s: number) => new Date(T0.getTime() + s * 1000);
const mapRow = (robotId: string, s: number, siteId = seed.A.siteIds[0]): TelemetryRow => ({
  robotId,
  siteId,
  time: at(s),
  frame: "map",
  xM: 1.5 + s,
  yM: -2,
  headingRad: 0.5,
  mapVersion: 4_000_000_000, // above int4: the column is bigint, as the wire's uint32
  confidence: 0.9,
  batteryPercent: 81,
  activity: "inspecting",
  linkType: "wifi",
  signalPercent: 80,
});

const write = (tenantId: string, rows: TelemetryRow[]) =>
  writeTelemetry(link, tenantId, rows, { requestId: newRequestId() });

const readAsApi = (tenantId: string) =>
  api.tx({ tenantId, requestId: newRequestId(), actor: { kind: "system" } }, (q) =>
    q.query<{ robot_id: string; frame: string; x_m: number; map_version: string }>(
      "SELECT robot_id, frame, x_m, map_version::text AS map_version FROM app.telemetry_samples ORDER BY time",
    ),
  );

describe("writeTelemetry (robot-link)", () => {
  it("inserts every row of a tenant in one statement, readable by api's tenant role", async () => {
    const rows = [mapRow(seed.A.robotId, 0), mapRow(seed.A.robotId, 1)];
    rows.push({
      robotId: seed.A.robotId,
      siteId: seed.A.siteIds[0],
      time: at(2),
      frame: "geo",
      latitudeDeg: 41.9981,
      longitudeDeg: 21.4254,
      headingRad: 0,
      accuracyM: 2.5,
    });
    rows.push({
      robotId: seed.A.robotId,
      siteId: seed.A.siteIds[0],
      time: at(3),
      frame: "unknown",
    });
    expect(await write(seed.A.tenantId, rows)).toBe(4);
    const read = await readAsApi(seed.A.tenantId);
    expect(read.map((r) => r.frame)).toEqual(["map", "map", "geo", "unknown"]);
    expect(read[0]?.map_version).toBe("4000000000");
    expect(await readAsApi(seed.B.tenantId)).toEqual([]);
  });

  it("stores the site each sample was taken at (F-14a)", async () => {
    await write(seed.A.tenantId, [
      mapRow(seed.A.robotId, 0, seed.A.siteIds[0]),
      mapRow(seed.A.robotId, 1, seed.A.siteIds[1]),
    ]);
    const read = await api.tx(
      { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
      (q) =>
        q.query<{ site_id: string }>("SELECT site_id FROM app.telemetry_samples ORDER BY time"),
    );
    expect(read.map((r) => r.site_id)).toEqual([seed.A.siteIds[0], seed.A.siteIds[1]]);
  });

  it("ignores a duplicate (robot, time)", async () => {
    await write(seed.A.tenantId, [mapRow(seed.A.robotId, 0)]);
    await write(seed.A.tenantId, [mapRow(seed.A.robotId, 0), mapRow(seed.A.robotId, 1)]);
    expect(await readAsApi(seed.A.tenantId)).toHaveLength(2);
  });

  it("refuses a row for another tenant's robot", async () => {
    // The robot belongs to B; under A's tenant its foreign key cannot be met,
    // and RLS refuses B's tenant_id.
    await expectSqlState(write(seed.A.tenantId, [mapRow(seed.B.robotId, 0)]), "23503");
    await expectSqlState(
      link.tx(
        { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
        (q) =>
          q.query(
            "INSERT INTO app.telemetry_samples (tenant_id, robot_id, time, frame) VALUES ($1, $2, now(), 'unknown')",
            [seed.B.tenantId, seed.B.robotId],
          ),
        SEED,
      ),
      "42501",
    );
  });

  it("refuses a map row without coordinates (the table's CHECKs)", async () => {
    await expectSqlState(
      write(seed.A.tenantId, [
        { robotId: seed.A.robotId, siteId: seed.A.siteIds[0], time: at(0), frame: "map" },
      ]),
      "23514",
    );
  });
});

describe("api's tenant role", () => {
  it("cannot insert telemetry", async () => {
    await expectSqlState(
      api.tx(
        { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
        (q) =>
          q.query(
            "INSERT INTO app.telemetry_samples (tenant_id, robot_id, time, frame) VALUES ($1, $2, now(), 'unknown')",
            [seed.A.tenantId, seed.A.robotId],
          ),
        SEED,
      ),
      "42501",
    );
  });
});

describe("app.robot_link_prune_telemetry", () => {
  it("drops chunks older than 90 days of the three tables and keeps newer ones (ADR-0052)", async () => {
    const old = new Date(Date.now() - 100 * 24 * 3600 * 1000);
    const recent = new Date(Date.now() - 24 * 3600 * 1000);
    for (const time of [old, recent]) {
      await superuser.query(
        "INSERT INTO app.telemetry_samples (tenant_id, robot_id, time, frame) VALUES ($1, $2, $3, 'unknown')",
        [seed.A.tenantId, seed.A.robotId, time],
      );
      await superuser.query(
        `INSERT INTO app.robot_state_changes (tenant_id, robot_id, time, connected, paused,
           manual_run, changed) VALUES ($1, $2, $3, true, false, false, '{connected}')`,
        [seed.A.tenantId, seed.A.robotId, time],
      );
      await superuser.query(
        `INSERT INTO app.robot_events (tenant_id, robot_id, site_id, time, received_at,
           received_seq, from_previous_boot, event_id, type, gap_before)
         VALUES ($1, $2, $3, $4, $4, 1, false, gen_random_uuid()::text, 'mission_started', false)`,
        [seed.A.tenantId, seed.A.robotId, seed.A.siteIds[0], time],
      );
    }
    expect(await pruneTelemetry(dedicated)).toBeGreaterThanOrEqual(3);
    for (const table of ["telemetry_samples", "robot_state_changes", "robot_events"]) {
      const left = await superuser.query<{ time: Date }>(
        `SELECT time FROM app.${table} WHERE robot_id = $1`,
        [seed.A.robotId],
      );
      expect(
        left.rows.map((r) => r.time.getTime()),
        table,
      ).toEqual([recent.getTime()]);
    }
  });

  it("is not callable by api's login", async () => {
    const c = await connect("humanagi_api");
    try {
      await expectSqlState(c.query("SELECT app.robot_link_prune_telemetry()"), "42501");
    } finally {
      await c.end();
    }
  });
});
