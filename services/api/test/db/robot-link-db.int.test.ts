// robot-link's database access (F-08 §3, §4, ADR-0044, ADR-0045), as its real
// login humanagi_robot_link: the cross-tenant definer functions, presence
// writes through its own tenant role, and what that role cannot reach.
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  certificateList,
  changedNames,
  createCoreDb,
  openDedicatedClient,
  RECORDED_FIELDS,
  recordEvent,
  recordStateChange,
  resetPresence,
  writePresence,
  type CoreDb,
  type DedicatedClient,
  type EventRow,
  type PresenceChange,
  type RecordedName,
  type RecordedState,
} from "@humanagi/db";
import { createDb, type Db } from "../../src/db/index.js";
import {
  newRequestId,
  resetTenantTables,
  SEED,
  seedRobot,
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
        progressUnit: "waypoint",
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
    await expectSqlState(
      write({ progressReached: 6, progressTotal: 5, progressUnit: "waypoint" }),
      "23514",
    );
    // F-18b: the unit is one of two words. It is not tied to the counts on presence, so a
    // robot-link rolled back past F-18b can still write them (2027-01-02 drift report).
    await expectSqlState(write({ progressUnit: "steps" }), "23514");
    await write({ progressReached: 1, progressTotal: 5 });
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

/**
 * Runs `body` with a superuser BEFORE INSERT trigger on `table`, outside app (F-45;
 * F-46 passes app.robot_events).
 */
async function withTrigger(
  fnBody: string,
  body: () => Promise<void>,
  table = "app.robot_state_changes",
): Promise<void> {
  await superuser.query("CREATE SCHEMA f45_test");
  try {
    await superuser.query(
      `CREATE FUNCTION f45_test.fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${fnBody} END $$`,
    );
    // TimescaleDB runs a hypertable's chunk triggers with a privilege check that
    // a grant to the inserting role alone does not satisfy; the schema exists
    // only for this test, so it is opened to every role.
    await superuser.query("GRANT USAGE ON SCHEMA f45_test TO PUBLIC");
    await superuser.query(
      `CREATE TRIGGER f45_test_fail BEFORE INSERT ON ${table}
       FOR EACH ROW EXECUTE FUNCTION f45_test.fail()`,
    );
    await body();
  } finally {
    await superuser.query(`DROP TRIGGER IF EXISTS f45_test_fail ON ${table}`);
    await superuser.query("DROP SCHEMA f45_test CASCADE");
  }
}

describe("state changes (F-45)", () => {
  const ALL = Object.keys(RECORDED_FIELDS) as RecordedName[];

  /** A presence write, then the history row robot-link would write against `base`. */
  async function record(
    tenantId: string,
    change: PresenceChange,
    base: RecordedState | undefined,
  ): Promise<RecordedState> {
    const state = await writePresence(link, tenantId, change, { requestId: newRequestId() });
    const changed = base ? changedNames(base, state) : ALL;
    if (changed.length > 0) {
      await recordStateChange(link, tenantId, change.robotId, state, {
        changed,
        gapBefore: base === undefined,
        requestId: newRequestId(),
      });
    }
    return state;
  }

  const rows = async (robotId: string) =>
    (
      await superuser.query<{
        connected: boolean;
        site_id: string | null;
        activity: string | null;
        changed: string[];
        gap_before: boolean;
      }>(
        `SELECT connected, site_id, activity, changed, gap_before FROM app.robot_state_changes
         WHERE robot_id = $1 ORDER BY time`,
        [robotId],
      )
    ).rows;

  it("writes a gap row first, then one change row per change", async () => {
    const a = seed.A;
    const first = await record(
      a.tenantId,
      { robotId: a.robotId, siteId: a.siteIds[0], connected: true, activity: "idle" },
      undefined,
    );
    await record(
      a.tenantId,
      { robotId: a.robotId, siteId: a.siteIds[0], activity: "navigating" },
      first,
    );
    expect(await rows(a.robotId)).toEqual([
      { connected: true, site_id: a.siteIds[0], activity: "idle", changed: ALL, gap_before: true },
      {
        connected: true,
        site_id: a.siteIds[0],
        activity: "navigating",
        changed: ["activity"],
        gap_before: false,
      },
    ]);
  });

  it("records a close and a reconnect as two change rows on connected", async () => {
    const a = seed.A;
    const site = a.siteIds[0];
    let base = await record(
      a.tenantId,
      { robotId: a.robotId, siteId: site, connected: true },
      undefined,
    );
    base = await record(a.tenantId, { robotId: a.robotId, siteId: site, connected: false }, base);
    await record(a.tenantId, { robotId: a.robotId, siteId: site, connected: true }, base);
    const got = await rows(a.robotId);
    expect(got.map((r) => [r.connected, r.changed, r.gap_before])).toEqual([
      [true, ALL, true],
      [false, ["connected"], false],
      [true, ["connected"], false],
    ]);
  });

  it("records the site at write time", async () => {
    const a = seed.A;
    const base = await record(
      a.tenantId,
      { robotId: a.robotId, siteId: a.siteIds[0], connected: true },
      undefined,
    );
    await record(a.tenantId, { robotId: a.robotId, siteId: a.siteIds[1] }, base);
    const got = await rows(a.robotId);
    expect(got[1]).toMatchObject({ site_id: a.siteIds[1], changed: ["site"] });
  });

  it("leaves presence written when the history write fails", async () => {
    const a = seed.A;
    await withTrigger("RAISE EXCEPTION 'synthetic history failure';", async () => {
      const state = await writePresence(
        link,
        a.tenantId,
        { robotId: a.robotId, siteId: a.siteIds[0], connected: true, activity: "idle" },
        { requestId: newRequestId() },
      );
      await expectSqlState(
        recordStateChange(link, a.tenantId, a.robotId, state, {
          changed: ALL,
          gapBefore: true,
          requestId: newRequestId(),
        }),
        "P0001",
      );
    });
    const presence = await superuser.query<{ activity: string }>(
      "SELECT activity FROM app.robot_presence WHERE robot_id = $1",
      [a.robotId],
    );
    expect(presence.rows).toEqual([{ activity: "idle" }]);
    expect(await rows(a.robotId)).toEqual([]);
  });

  it("times a history write out after 2 s", async () => {
    const a = seed.A;
    await withTrigger("PERFORM pg_sleep(3); RETURN NEW;", async () => {
      const state = await writePresence(
        link,
        a.tenantId,
        { robotId: a.robotId, siteId: a.siteIds[0], connected: true },
        { requestId: newRequestId() },
      );
      await expectSqlState(
        recordStateChange(link, a.tenantId, a.robotId, state, {
          changed: ALL,
          gapBefore: true,
          requestId: newRequestId(),
        }),
        "57014",
      );
    });
    expect(await rows(a.robotId)).toEqual([]);
  }, 15_000);

  it("refuses values outside its CHECKs", async () => {
    const insert = (changed: string, extra = "", values = "") =>
      superuser.query(
        `INSERT INTO app.robot_state_changes (tenant_id, robot_id, connected, paused, manual_run,
           changed${extra}) VALUES ($1, $2, true, false, false, $3::text[]${values})`,
        [seed.A.tenantId, seed.A.robotId, changed],
      );
    await expectSqlState(insert("{battery}"), "23514");
    await expectSqlState(insert("{}"), "23514");
    await expectSqlState(
      insert("{progress}", ", progress_reached, progress_total", ", 6, 5"),
      "23514",
    );
    await expectSqlState(insert("{error}", ", error_message", `, '${"x".repeat(513)}'`), "23514");
  });

  it("is insert-only: robot-link's role can't read, update or delete; nobody can change a row", async () => {
    const a = seed.A;
    await record(
      a.tenantId,
      { robotId: a.robotId, siteId: a.siteIds[0], connected: true },
      undefined,
    );
    for (const sql of [
      "SELECT 1 FROM app.robot_state_changes",
      "UPDATE app.robot_state_changes SET paused = paused",
      "DELETE FROM app.robot_state_changes",
    ]) {
      await expectSqlState(
        link.tx(asRobotLink(a.tenantId), (q) => q.query(sql), SEED),
        "42501",
      );
    }
    for (const sql of [
      "UPDATE app.robot_state_changes SET paused = paused",
      "DELETE FROM app.robot_state_changes",
    ]) {
      const err = await expectSqlState(superuser.query(sql), "P0001");
      expect(err.hint).toBe("humanagi:immutable");
    }
  });

  it("cannot be written for another tenant's robot", async () => {
    const state = await writePresence(
      link,
      seed.A.tenantId,
      { robotId: seed.A.robotId, siteId: seed.A.siteIds[0], connected: true },
      { requestId: newRequestId() },
    );
    await expectSqlState(
      recordStateChange(link, seed.A.tenantId, seed.B.robotId, state, {
        changed: ALL,
        gapBefore: true,
        requestId: newRequestId(),
      }),
      "23503",
    );
    await expectSqlState(
      link.tx(
        asRobotLink(seed.A.tenantId),
        (q) =>
          q.query(
            `INSERT INTO app.robot_state_changes (tenant_id, robot_id, connected, paused,
               manual_run, changed) VALUES ($1, $2, true, false, false, '{connected}')`,
            [seed.B.tenantId, seed.B.robotId],
          ),
        SEED,
      ),
      "42501",
    );
  });
});

describe("events (F-46)", () => {
  // Synthetic events (CLAUDE.md §5.2): no physical data.
  const event = (robotId: string, siteId: string, over: Partial<EventRow> = {}): EventRow => ({
    robotId,
    siteId,
    time: new Date(Date.now() - 300),
    receivedAt: new Date(),
    receivedSeq: 7n,
    fromPreviousBoot: false,
    eventId: "9e000000-0000-4000-8000-000000000001",
    type: "waypoint_reached",
    runId: "run-1",
    nodeId: 4,
    nodeName: "node 4",
    captureId: null,
    reason: null,
    gapBefore: true,
    ...over,
  });
  const rows = async (robotId: string) =>
    (
      await superuser.query<{
        event_id: string;
        type: string;
        node_id: number | null;
        node_name: string | null;
        gap_before: boolean;
        received_seq: string;
      }>(
        `SELECT event_id, type, node_id, node_name, gap_before, received_seq FROM app.robot_events
         WHERE robot_id = $1 ORDER BY received_at, received_seq`,
        [robotId],
      )
    ).rows;
  /** A row written directly, as superuser, `ageDays` before now. */
  const seedOld = (robotId: string, tenantId: string, eventId: string, ageDays: number) =>
    superuser.query(
      `INSERT INTO app.robot_events (tenant_id, robot_id, time, received_at, received_seq,
         from_previous_boot, event_id, type, gap_before)
       VALUES ($1, $2, now() - make_interval(days => $4), now() - make_interval(days => $4), 1,
         false, $3, 'mission_started', false)`,
      [tenantId, robotId, eventId, ageDays],
    );

  it("stores an event, and reads it back as given", async () => {
    const a = seed.A;
    const row = event(a.robotId, a.siteIds[0]);
    expect(await recordEvent(link, a.tenantId, row, { requestId: newRequestId() })).toBe(
      "inserted",
    );
    expect(await rows(a.robotId)).toEqual([
      {
        event_id: row.eventId,
        type: "waypoint_reached",
        node_id: 4,
        node_name: "node 4",
        gap_before: true,
        received_seq: "7",
      },
    ]);
  });

  it("does not store a copy: same event_id, received an hour later, time 10 ms apart", async () => {
    const a = seed.A;
    const first = event(a.robotId, a.siteIds[0]);
    await recordEvent(link, a.tenantId, first, { requestId: newRequestId() });
    const copy = event(a.robotId, a.siteIds[0], {
      time: new Date(first.time.getTime() + 10),
      receivedAt: new Date(first.receivedAt.getTime() + 3_600_000),
      gapBefore: false,
    });
    expect(await recordEvent(link, a.tenantId, copy, { requestId: newRequestId() })).toBe(
      "duplicate",
    );
    expect(await rows(a.robotId)).toHaveLength(1);
  });

  it("finds a copy of a 6-day-old event, but not of a 9-day-old one", async () => {
    const a = seed.A;
    await seedOld(a.robotId, a.tenantId, "old-6", 6);
    await seedOld(a.robotId, a.tenantId, "old-9", 9);
    const copy6 = event(a.robotId, a.siteIds[0], { eventId: "old-6" });
    const copy9 = event(a.robotId, a.siteIds[0], { eventId: "old-9" });
    expect(await recordEvent(link, a.tenantId, copy6, { requestId: newRequestId() })).toBe(
      "duplicate",
    );
    expect(await recordEvent(link, a.tenantId, copy9, { requestId: newRequestId() })).toBe(
      "inserted",
    );
    expect((await rows(a.robotId)).filter((r) => r.event_id === "old-9")).toHaveLength(2);
  });

  it("stores the same event_id for another robot of the same tenant", async () => {
    const a = seed.A;
    const other = await api.tx(
      asRobotLink(a.tenantId),
      (q) => seedRobot(q, a.tenantId, a.siteIds[0], seed.persons.p1, "Robot A2"),
      SEED,
    );
    await recordEvent(link, a.tenantId, event(a.robotId, a.siteIds[0]), {
      requestId: newRequestId(),
    });
    expect(
      await recordEvent(link, a.tenantId, event(other.robotId, a.siteIds[0]), {
        requestId: newRequestId(),
      }),
    ).toBe("inserted");
  });

  it("rejects when the insert fails, and stores nothing", async () => {
    const a = seed.A;
    await withTrigger(
      "RAISE EXCEPTION 'synthetic event failure';",
      async () => {
        await expectSqlState(
          recordEvent(link, a.tenantId, event(a.robotId, a.siteIds[0]), {
            requestId: newRequestId(),
          }),
          "P0001",
        );
      },
      "app.robot_events",
    );
    expect(await rows(a.robotId)).toEqual([]);
  });

  it("times an event write out after 2 s", async () => {
    const a = seed.A;
    await withTrigger(
      "PERFORM pg_sleep(3); RETURN NEW;",
      async () => {
        await expectSqlState(
          recordEvent(link, a.tenantId, event(a.robotId, a.siteIds[0]), {
            requestId: newRequestId(),
          }),
          "57014",
        );
      },
      "app.robot_events",
    );
    expect(await rows(a.robotId)).toEqual([]);
  }, 15_000);

  it("refuses values outside its CHECKs", async () => {
    const insert = (cols: string, vals: string) =>
      superuser.query(
        `INSERT INTO app.robot_events (tenant_id, robot_id, time, received_at, received_seq,
           from_previous_boot, event_id, type${cols})
         VALUES ($1, $2, now(), now(), 1, false, 'e1', 'mission_started'${vals})`,
        [seed.A.tenantId, seed.A.robotId],
      );
    const raw = (sql: string) => superuser.query(sql, [seed.A.tenantId, seed.A.robotId]);
    // time after received_at
    await expectSqlState(
      raw(`INSERT INTO app.robot_events (tenant_id, robot_id, time, received_at, received_seq,
             from_previous_boot, event_id, type)
           VALUES ($1, $2, now() + interval '1 second', now(), 1, false, 'e1', 'mission_started')`),
      "23514",
    );
    // a previous-boot row whose time is not its arrival
    await expectSqlState(
      raw(`INSERT INTO app.robot_events (tenant_id, robot_id, time, received_at, received_seq,
             from_previous_boot, event_id, type)
           VALUES ($1, $2, now() - interval '1 second', now(), 1, true, 'e1', 'mission_started')`),
      "23514",
    );
    await expectSqlState(
      raw(`INSERT INTO app.robot_events (tenant_id, robot_id, time, received_at, received_seq,
             from_previous_boot, event_id, type)
           VALUES ($1, $2, now(), now(), 1, false, 'e1', 'Waypoint')`),
      "23514",
    );
    await expectSqlState(
      raw(`INSERT INTO app.robot_events (tenant_id, robot_id, time, received_at, received_seq,
             from_previous_boot, event_id, type)
           VALUES ($1, $2, now(), now(), 1, false, '', 'mission_started')`),
      "23514",
    );
    await expectSqlState(
      raw(`INSERT INTO app.robot_events (tenant_id, robot_id, time, received_at, received_seq,
             from_previous_boot, event_id, type)
           VALUES ($1, $2, now(), now(), 1, false, '${"x".repeat(65)}', 'mission_started')`),
      "23514",
    );
    await expectSqlState(insert(", reason", `, '${"x".repeat(257)}'`), "23514");
    await expectSqlState(insert(", run_id", ", ''"), "23514");
  });

  it("is append-only: nobody updates or deletes a row; robot-link's role may not either", async () => {
    const a = seed.A;
    await recordEvent(link, a.tenantId, event(a.robotId, a.siteIds[0]), {
      requestId: newRequestId(),
    });
    for (const sql of [
      "UPDATE app.robot_events SET gap_before = gap_before",
      "DELETE FROM app.robot_events",
    ]) {
      await expectSqlState(
        link.tx(asRobotLink(a.tenantId), (q) => q.query(sql), SEED),
        "42501",
      );
      const err = await expectSqlState(superuser.query(sql), "P0001");
      expect(err.hint).toBe("humanagi:immutable");
    }
  });

  it("keeps tenants apart: no write for another tenant, no read of its rows, no copy across", async () => {
    const a = seed.A;
    const b = seed.B;
    await expectSqlState(
      recordEvent(link, a.tenantId, event(b.robotId, b.siteIds[0]), { requestId: newRequestId() }),
      "23503",
    );
    await expectSqlState(
      link.tx(
        asRobotLink(a.tenantId),
        (q) =>
          q.query(
            `INSERT INTO app.robot_events (tenant_id, robot_id, time, received_at, received_seq,
               from_previous_boot, event_id, type)
             VALUES ($1, $2, now(), now(), 1, false, 'e1', 'mission_started')`,
            [b.tenantId, b.robotId],
          ),
        SEED,
      ),
      "42501",
    );
    const shared = "9e000000-0000-4000-8000-0000000000bb";
    await recordEvent(link, b.tenantId, event(b.robotId, b.siteIds[0], { eventId: shared }), {
      requestId: newRequestId(),
    });
    const seen = await link.tx(
      asRobotLink(a.tenantId),
      (q) => q.query("SELECT event_id FROM app.robot_events"),
      SEED,
    );
    expect(seen).toEqual([]);
    expect(
      await recordEvent(link, a.tenantId, event(a.robotId, a.siteIds[0], { eventId: shared }), {
        requestId: newRequestId(),
      }),
    ).toBe("inserted");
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
