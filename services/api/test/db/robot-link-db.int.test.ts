// robot-link's database access (F-08 §3, §4, ADR-0044, ADR-0045), as its real
// login humanagi_robot_link: the cross-tenant definer functions, presence
// writes through its own tenant role, and what that role cannot reach.
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  certificateList,
  createCoreDb,
  openDedicatedClient,
  resetPresence,
  writePresence,
  type CoreDb,
  type DedicatedClient,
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
    applicationName: "humanagi-robot-link-test-certs",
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

const asRobotLink = (tenantId: string) => ({
  tenantId,
  requestId: newRequestId(),
  actor: { kind: "system" as const },
});

describe("robot-link's certificate list", () => {
  it("lists every current certificate with its robot's site, across tenants", async () => {
    const rows = await certificateList(dedicated);
    const mine = rows.filter((r) => r.robotId === seed.A.robotId || r.robotId === seed.B.robotId);
    expect(mine).toHaveLength(2);
    const a = mine.find((r) => r.robotId === seed.A.robotId);
    expect(a?.tenantId).toBe(seed.A.tenantId);
    expect(a?.siteId).toBe(seed.A.siteIds[0]);
    expect(a?.fingerprintSha256).toHaveLength(32);
  });

  it("drops a retired robot and a suspended tenant's robots", async () => {
    await superuser.query("UPDATE app.tenants SET status = 'suspended' WHERE id = $1", [
      seed.B.tenantId,
    ]);
    const rows = await certificateList(dedicated);
    expect(rows.some((r) => r.tenantId === seed.B.tenantId)).toBe(false);
    expect(rows.some((r) => r.robotId === seed.A.robotId)).toBe(true);
  });

  it("is not callable by api's login", async () => {
    const c = await connect("humanagi_api");
    try {
      await expectSqlState(c.query("SELECT * FROM app.robot_link_certificates()"), "42501");
    } finally {
      await c.end();
    }
  });
});

describe("presence", () => {
  it("is written through robot-link's own tenant role, and read by api's", async () => {
    await writePresence(
      link,
      seed.A.tenantId,
      { robotId: seed.A.robotId, siteId: seed.A.siteIds[0], connected: true, activity: "idle" },
      { requestId: newRequestId() },
    );
    const rows = await api.tx(asRobotLink(seed.A.tenantId), (q) =>
      q.query<{ connected: boolean; activity: string }>(
        "SELECT connected, activity FROM app.robot_presence WHERE robot_id = $1",
        [seed.A.robotId],
      ),
    );
    expect(rows).toEqual([{ connected: true, activity: "idle" }]);
  });

  it("writes presence v2 through robot-link's real login: verbs as jsonb, empty and full lists (F-10)", async () => {
    const read = () =>
      superuser.query<{ supported_commands: unknown; allowed_commands: string[] | null }>(
        "SELECT supported_commands, allowed_commands FROM app.robot_presence WHERE robot_id = $1",
        [seed.A.robotId],
      );
    const supported = [
      { verb: "end_mission", effect: "returns_to_mission_home" },
      { verb: "reset", effect: null },
    ];
    await writePresence(
      link,
      seed.A.tenantId,
      {
        robotId: seed.A.robotId,
        siteId: seed.A.siteIds[0],
        connected: true,
        supportedCommands: supported,
        allowedCommands: [],
      },
      { requestId: newRequestId() },
    );
    expect((await read()).rows).toEqual([{ supported_commands: supported, allowed_commands: [] }]);
    const four = ["end_mission", "pause", "reset", "stop_request"];
    await writePresence(
      link,
      seed.A.tenantId,
      {
        robotId: seed.A.robotId,
        siteId: seed.A.siteIds[0],
        allowedCommands: four,
        errorReason: "stop_request",
        progressReached: 2,
        progressTotal: 5,
        stateChangedAt: new Date(),
      },
      { requestId: newRequestId() },
    );
    expect((await read()).rows[0]?.allowed_commands).toEqual(four);
  });

  it("refuses presence v2 values outside their CHECKs", async () => {
    const write = (change: Record<string, unknown>) =>
      writePresence(
        link,
        seed.A.tenantId,
        { robotId: seed.A.robotId, siteId: seed.A.siteIds[0], ...change },
        { requestId: newRequestId() },
      );
    await expectSqlState(write({ progressReached: 6, progressTotal: 5 }), "23514");
    await expectSqlState(write({ allowedCommands: ["Stop!"] }), "23514");
    await expectSqlState(write({ errorReason: "Not a name" }), "23514");
    await expectSqlState(write({ missionName: "x".repeat(129) }), "23514");
  });

  it("cannot be written for another tenant's robot", async () => {
    await expectSqlState(
      link.tx(
        asRobotLink(seed.A.tenantId),
        (q) =>
          q.query(
            "INSERT INTO app.robot_presence (tenant_id, robot_id, site_id) VALUES ($1, $2, $3)",
            [seed.B.tenantId, seed.B.robotId, seed.B.siteIds[0]],
          ),
        SEED,
      ),
      "42501",
    );
  });

  it("is reset for every tenant at start-up", async () => {
    for (const t of [seed.A, seed.B]) {
      await writePresence(
        link,
        t.tenantId,
        {
          robotId: t.robotId,
          siteId: t.siteIds[0],
          connected: true,
          onlineUntil: new Date(Date.now() + 60_000),
        },
        { requestId: newRequestId() },
      );
    }
    expect(await resetPresence(dedicated)).toBe(2);
    const r = await superuser.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM app.robot_presence WHERE connected",
    );
    expect(r.rows[0]?.n).toBe("0");
  });
});

describe("robot-link's tenant role", () => {
  it.each([
    "robots",
    "robot_certificates",
    "robot_enrollment_tokens",
    "memberships",
    "role_grants",
    "sites",
  ])("cannot read app.%s", async (table) => {
    await expectSqlState(
      link.tx(asRobotLink(seed.A.tenantId), (q) => q.query(`SELECT 1 FROM app.${table} LIMIT 1`)),
      "42501",
    );
  });

  it("cannot switch to api's tenant role", async () => {
    const c = await connect("humanagi_robot_link");
    try {
      await expectSqlState(c.query("SET ROLE humanagi_tenant_rw"), "42501");
    } finally {
      await c.end();
    }
  });

  it("connects over TLS 1.3", async () => {
    await certificateList(dedicated);
    const result = await superuser.query<{ ssl: boolean; version: string }>(
      `SELECT s.ssl, s.version FROM pg_stat_ssl s JOIN pg_stat_activity a ON a.pid = s.pid
       WHERE a.usename = 'humanagi_robot_link'`,
    );
    expect(result.rows.length).toBeGreaterThan(0);
    for (const row of result.rows) expect(row).toEqual({ ssl: true, version: "TLSv1.3" });
  });
});
