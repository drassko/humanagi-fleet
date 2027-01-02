import { describe, expect, it, vi } from "vitest";
import {
  Activity,
  CommandEffect,
  CommandVerb,
  ErrorReason,
  LinkType,
  MissionResult,
  type StateSnapshot,
} from "@humanagi/proto";
import type { CoreDb } from "@humanagi/db";
import { createLogger } from "@humanagi/shared";
import {
  cutUtf8,
  DbPresence,
  LEASE_MS,
  same,
  snapshotFields,
  supportedCommands,
} from "./presence.js";
import { Stats } from "./stats.js";

const RUN = "3f000000-0000-4000-8000-000000000001";

/** Presence columns' defaults, as app.robot_presence declares them. */
const PRESENCE_DEFAULTS: Record<string, unknown> = {
  site_id: null,
  connected: false,
  activity: null,
  maintenance_reason: null,
  paused: false,
  error_id: null,
  error_reason: null,
  error_message: null,
  error_reset_required: null,
  run_id: null,
  mission_name: null,
  manual_run: false,
  mission_result: null,
  progress_reached: null,
  progress_total: null,
  progress_unit: null,
};

/**
 * A fake presence table: answers each presence upsert with the robot's row,
 * merged over the defaults as the real upsert merges, and [] to anything else.
 */
function presenceTable(): (sql: string, params: unknown[]) => object[] {
  const rows = new Map<unknown, Record<string, unknown>>();
  return (sql, params) => {
    if (!sql.startsWith("INSERT INTO app.robot_presence")) return [];
    const columns = /\(([^)]*)\) VALUES/.exec(sql)?.[1]?.split(", ") ?? [];
    const row = { ...PRESENCE_DEFAULTS, ...rows.get(params[1]) };
    columns.forEach((column, i) => {
      if (column in PRESENCE_DEFAULTS) row[column] = params[i];
    });
    rows.set(params[1], row);
    return [row];
  };
}

const snapshot = (over: Partial<StateSnapshot> = {}): StateSnapshot => ({
  activity: Activity.ACTIVITY_INSPECTING,
  runId: RUN,
  mission: undefined,
  missionResult: MissionResult.MISSION_RESULT_UNSPECIFIED,
  progress: undefined,
  error: undefined,
  battery: { socPercent: 81.6, charging: false, currentMa: 0 },
  pose: undefined,
  allowedCommands: [],
  paused: false,
  maintenanceActive: false,
  maintenanceReason: "",
  manualRun: false,
  ageMs: 0,
  link: undefined,
  ...over,
});

describe("snapshotFields", () => {
  it("maps a StateSnapshot to presence fields", () => {
    expect(snapshotFields(snapshot())).toEqual({
      activity: "inspecting",
      paused: false,
      runId: RUN,
      manualRun: false,
      missionResult: null,
      errorId: null,
      batteryPercent: 82,
      linkType: null,
      signalPercent: null,
      allowedCommands: [],
      errorReason: null,
      errorMessage: null,
      errorResetRequired: null,
      maintenanceReason: null,
      charging: false,
      missionName: null,
      progressReached: null,
      progressTotal: null,
      progressUnit: null,
    });
  });

  it("maps presence v2: sorted verbs, error, maintenance, mission and progress (F-10 §2)", () => {
    const f = snapshotFields(
      snapshot({
        allowedCommands: [
          CommandVerb.COMMAND_VERB_STOP_REQUEST,
          CommandVerb.COMMAND_VERB_END_MISSION,
        ],
        error: {
          errorId: "e-2",
          reason: ErrorReason.ERROR_REASON_STOP_REQUEST,
          message: "stopped by the platform",
          resetRequired: true,
        },
        maintenanceActive: true,
        maintenanceReason: "lidar cleaning",
        battery: { socPercent: 40, charging: true, currentMa: 0 },
        mission: { robotMission: { name: "Route A", sizeBytes: 1n, sha256: Buffer.alloc(0) } },
        progress: {
          reachedWaypoints: 4,
          totalWaypoints: 9,
          currentNode: 0,
          targetNode: 0,
          graphId: "",
          mapVersion: 0,
        },
      }),
    );
    expect(f).toMatchObject({
      allowedCommands: ["end_mission", "stop_request"],
      errorReason: "stop_request",
      errorMessage: "stopped by the platform",
      errorResetRequired: true,
      maintenanceReason: "lidar cleaning",
      charging: true,
      missionName: "Route A",
      progressReached: 4,
      progressTotal: 9,
      progressUnit: "waypoint",
    });
  });

  it("makes odd values valid: progress clamped, unknown enums null, maintenance only when active", () => {
    const f = snapshotFields(
      snapshot({
        allowedCommands: [99 as CommandVerb, CommandVerb.COMMAND_VERB_UNSPECIFIED],
        error: { errorId: "e-3", reason: 42 as ErrorReason, message: "", resetRequired: false },
        maintenanceActive: false,
        maintenanceReason: "left over",
        progress: {
          reachedWaypoints: 12,
          totalWaypoints: 9,
          currentNode: 0,
          targetNode: 0,
          graphId: "",
          mapVersion: 0,
        },
      }),
    );
    expect(f).toMatchObject({
      allowedCommands: [],
      errorReason: null,
      errorMessage: null,
      errorResetRequired: false,
      maintenanceReason: null,
      progressReached: 9,
      progressTotal: 9,
    });
  });

  it("stores the step fields with unit step, over the waypoint fields (F-18b §7)", () => {
    const f = snapshotFields(
      snapshot({
        progress: {
          reachedWaypoints: 0,
          totalWaypoints: 0,
          completedSteps: 12,
          totalSteps: 60,
          currentNode: 0,
          targetNode: 0,
          graphId: "",
          mapVersion: 0,
        },
      }),
    );
    expect(f).toMatchObject({ progressReached: 12, progressTotal: 60, progressUnit: "step" });
  });

  it("reads an older shim's steps-as-waypoints as waypoints, as before (F-18b §7)", () => {
    const f = snapshotFields(
      snapshot({
        progress: {
          reachedWaypoints: 12,
          totalWaypoints: 60,
          currentNode: 0,
          targetNode: 0,
          graphId: "",
          mapVersion: 0,
        },
      }),
    );
    expect(f).toMatchObject({ progressReached: 12, progressTotal: 60, progressUnit: "waypoint" });
  });

  it("stores a report of 0 of 0 as no progress (F-18b §7)", () => {
    const f = snapshotFields(
      snapshot({
        progress: {
          reachedWaypoints: 0,
          totalWaypoints: 0,
          currentNode: 0,
          targetNode: 0,
          graphId: "",
          mapVersion: 0,
        },
      }),
    );
    expect(f).toMatchObject({ progressReached: null, progressTotal: null, progressUnit: null });
  });

  it("clears the error fields together when the error ID goes", () => {
    const f = snapshotFields(
      snapshot({
        error: {
          errorId: "",
          reason: ErrorReason.ERROR_REASON_OTHER,
          message: "stale",
          resetRequired: true,
        },
      }),
    );
    expect(f).toMatchObject({
      errorId: null,
      errorReason: null,
      errorMessage: null,
      errorResetRequired: null,
    });
  });

  it("cuts robot-written text to its byte limit on a UTF-8 character boundary", () => {
    expect(cutUtf8("", 10)).toBeNull();
    expect(cutUtf8("abc", 3)).toBe("abc");
    // "é" is two bytes: a cut at 3 bytes of "aéé" must not split the second one.
    expect(cutUtf8("aéé", 4)).toBe("aé");
    expect(cutUtf8("aéé", 5)).toBe("aéé");
    const long = snapshotFields(
      snapshot({
        mission: {
          robotMission: { name: "€".repeat(100), sizeBytes: 1n, sha256: Buffer.alloc(0) },
        },
      }),
    );
    expect(Buffer.byteLength(long.missionName ?? "", "utf8")).toBe(126);
  });

  it("compares lists by value", () => {
    const a = snapshotFields(snapshot({ allowedCommands: [CommandVerb.COMMAND_VERB_RESET] }));
    const b = snapshotFields(snapshot({ allowedCommands: [CommandVerb.COMMAND_VERB_RESET] }));
    expect(a.allowedCommands).not.toBe(b.allowedCommands);
    expect(same(a, b)).toBe(true);
    const c = snapshotFields(snapshot({ allowedCommands: [] }));
    expect(same(a, c)).toBe(false);
  });
});

describe("supportedCommands", () => {
  it("sorts Hello's verbs by name with their effects; drops unknown verbs and repeats", () => {
    expect(
      supportedCommands([
        {
          verb: CommandVerb.COMMAND_VERB_STOP_REQUEST,
          effect: CommandEffect.COMMAND_EFFECT_HALTS_AND_LATCHES_ERROR,
        },
        {
          verb: CommandVerb.COMMAND_VERB_END_MISSION,
          effect: CommandEffect.COMMAND_EFFECT_RETURNS_TO_MISSION_HOME,
        },
        { verb: CommandVerb.COMMAND_VERB_RESET, effect: 77 as CommandEffect },
        { verb: CommandVerb.COMMAND_VERB_RESET, effect: CommandEffect.COMMAND_EFFECT_CLEARS_ERROR },
        { verb: 99 as CommandVerb, effect: CommandEffect.COMMAND_EFFECT_UNSPECIFIED },
      ]),
    ).toEqual([
      { verb: "end_mission", effect: "returns_to_mission_home" },
      { verb: "reset", effect: null },
      { verb: "stop_request", effect: "halts_and_latches_error" },
    ]);
    expect(supportedCommands([])).toBeNull();
  });

  it("maps the robot's link; an unknown link type is stored as unknown (F-08 §10)", () => {
    expect(
      snapshotFields(
        snapshot({ link: { type: LinkType.LINK_TYPE_CELLULAR_4G, signalPercent: 55 } }),
      ),
    ).toMatchObject({ linkType: "cellular_4g", signalPercent: 55 });
    expect(
      snapshotFields(snapshot({ link: { type: LinkType.LINK_TYPE_WIFI, signalPercent: 4000 } })),
    ).toMatchObject({ linkType: "wifi", signalPercent: 100 });
    expect(snapshotFields(snapshot({ link: { type: 99 as LinkType } }))).toMatchObject({
      linkType: null,
      signalPercent: null,
    });
  });

  it("keeps a latched error ID and an ended run's result; drops a run ID that is not a UUID", () => {
    const f = snapshotFields(
      snapshot({
        activity: Activity.ACTIVITY_ERROR,
        runId: "not-a-uuid",
        missionResult: MissionResult.MISSION_RESULT_DONE,
        error: { errorId: "e-1", reason: 0, message: "" } as unknown as StateSnapshot["error"],
      }),
    );
    expect(f).toMatchObject({
      activity: "error",
      runId: null,
      missionResult: "done",
      errorId: "e-1",
    });
  });
});

describe("DbPresence", () => {
  const target = {
    connectionId: "c1",
    tenantId: "00000000-0000-4000-8000-0000000000a1",
    robotId: "00000000-0000-4000-8000-0000000000b1",
    siteId: "5e000000-0000-4000-8000-000000000001",
  };
  const log = createLogger("t");
  log.level = "silent";

  const isUpsert = (s: string) => s.startsWith("INSERT INTO app.robot_presence");
  const isHistory = (s: string) => s.startsWith("INSERT INTO app.robot_state_changes");

  /**
   * A DbPresence over a fake core. `sql` and `params` hold the presence upserts
   * only (the `upserts()` view the plan names); `history` holds the
   * state-change inserts' parameters; `statements` every statement. `fail`
   * makes the next presence upsert or history insert fail.
   */
  function presence() {
    const sql: string[] = [];
    const params: unknown[][] = [];
    const history: unknown[][] = [];
    const statements: string[] = [];
    const exempt: (string | undefined)[] = [];
    const fail = { presence: false, history: false };
    const table = presenceTable();
    const core = {
      tx: vi.fn((_ctx, fn: (q: unknown) => Promise<unknown>, opts?: { auditExempt?: string }) => {
        exempt.push(opts?.auditExempt);
        return fn({
          query: (s: string, v: unknown[] = []) => {
            statements.push(s);
            if (isUpsert(s)) {
              if (fail.presence) {
                fail.presence = false;
                return Promise.reject(new Error("database down (synthetic)"));
              }
              sql.push(s);
              params.push(v);
            }
            if (isHistory(s)) {
              if (fail.history) {
                fail.history = false;
                return Promise.reject(
                  Object.assign(new Error("check (synthetic)"), { code: "23514" }),
                );
              }
              history.push(v);
            }
            return Promise.resolve(table(s, v));
          },
          audit: vi.fn(),
          afterCommit: vi.fn(),
        });
      }),
    } as unknown as CoreDb;
    const bus = { publish: vi.fn(() => Promise.resolve()), subscribe: vi.fn(), close: vi.fn() };
    const stats = new Stats();
    const p = new DbPresence(core, bus, stats, log, () => new Date(0));
    return { p, sql, params, history, statements, bus, exempt, stats, fail };
  }

  /** A presence upsert's value for a column. */
  const column = (sql: string | undefined, params: unknown[] | undefined, name: string) => {
    const cols = (/\(([^)]*)\) VALUES/.exec(sql ?? "")?.[1] ?? "").split(", ");
    return params?.[cols.indexOf(name)];
  };
  const ALL = [
    "connected",
    "site",
    "activity",
    "maintenance",
    "paused",
    "error",
    "run",
    "mission_result",
    "progress",
  ];

  it("writes Hello's verbs in the first write, as jsonb", async () => {
    const { p, sql, params } = presence();
    p.connected(target, [{ verb: "reset", effect: "clears_error" }]);
    await vi.waitFor(() => expect(sql).toHaveLength(1));
    expect(sql[0]).toContain("supported_commands");
    expect(params[0]).toContain('[{"verb":"reset","effect":"clears_error"}]');
  });

  it("sets state_changed_at on a snapshot write, never on a lease renewal", async () => {
    const { p, sql } = presence();
    p.snapshot(target, snapshot());
    p.renew(target);
    await vi.waitFor(() => expect(sql).toHaveLength(2));
    const [snap, renewal] = sql;
    expect(snap).toContain("state_changed_at");
    expect(renewal).not.toContain("state_changed_at");
  });

  it("writes an out-of-range snapshot, clamped", async () => {
    const { p, sql, params } = presence();
    p.snapshot(
      target,
      snapshot({
        progress: {
          reachedWaypoints: 50,
          totalWaypoints: 3,
          currentNode: 0,
          targetNode: 0,
          graphId: "",
          mapVersion: 0,
        },
      }),
    );
    await vi.waitFor(() => expect(sql).toHaveLength(1));
    expect(column(sql[0], params[0], "progress_reached")).toBe(3);
    expect(column(sql[0], params[0], "progress_total")).toBe(3);
  });

  it("writes a snapshot only when a presence field changes, publishing robot.state", async () => {
    const { p, sql, bus } = presence();
    p.snapshot(target, snapshot());
    p.snapshot(target, snapshot());
    p.snapshot(target, snapshot({ paused: true }));
    await vi.waitFor(() => expect(sql).toHaveLength(2));
    expect(bus.publish).toHaveBeenCalledTimes(2);
  });

  it("writes a robot's changes in order: a write waits for the previous one (F-10)", async () => {
    const order: unknown[] = [];
    let releaseFirst: () => void = () => undefined;
    let upserts = 0;
    const table = presenceTable();
    const core = {
      tx: vi.fn((_ctx, fn: (q: unknown) => Promise<unknown>) =>
        fn({
          query: async (s: string, v: unknown[] = []) => {
            if (isUpsert(s)) {
              upserts += 1;
              // The first presence upsert is slow; the second must not overtake it.
              if (upserts === 1) await new Promise<void>((r) => (releaseFirst = r));
              order.push(column(s, v, "activity"));
            }
            return table(s, v);
          },
          audit: vi.fn(),
          afterCommit: vi.fn(),
        }),
      ),
    } as unknown as CoreDb;
    const bus = { publish: vi.fn(() => Promise.resolve()), subscribe: vi.fn(), close: vi.fn() };
    const p = new DbPresence(core, bus, new Stats(), log, () => new Date(0));
    p.snapshot(target, snapshot({ activity: Activity.ACTIVITY_IDLE }));
    p.snapshot(target, snapshot({ activity: Activity.ACTIVITY_NAVIGATING }));
    await new Promise((r) => setTimeout(r, 20));
    expect(upserts).toBe(1);
    releaseFirst();
    await vi.waitFor(() => expect(order).toEqual(["idle", "navigating"]));
  });

  it("writes the next snapshot in full after a failed write, even if unchanged", async () => {
    const { p, sql, fail } = presence();
    fail.presence = true;
    p.snapshot(target, snapshot());
    await new Promise((r) => setTimeout(r, 20));
    p.snapshot(target, snapshot());
    await vi.waitFor(() => expect(sql).toHaveLength(1));
  });

  it("renews the lease without an event", async () => {
    const { p, sql, bus, exempt } = presence();
    p.renew(target);
    await vi.waitFor(() => expect(sql).toHaveLength(1));
    expect(sql[0]).toContain("online_until");
    expect(bus.publish).not.toHaveBeenCalled();
    expect(exempt).toEqual(["robot telemetry and presence"]);
    expect(LEASE_MS).toBe(60_000);
  });

  it("writes a move to the new site and tells both sites (F-08 §5)", async () => {
    const { p, sql, bus } = presence();
    const newSite = "5e000000-0000-4000-8000-000000000002";
    p.moved({ ...target, siteId: newSite }, target.siteId);
    await vi.waitFor(() => expect(sql).toHaveLength(1));
    expect(sql[0]).toContain("site_id");
    const sites = (bus.publish.mock.calls as unknown as [{ siteId: string }][]).map(
      ([e]) => e.siteId,
    );
    expect(sites.sort()).toEqual([target.siteId, newSite].sort());
  });

  describe("state changes (F-45)", () => {
    it("records a connect as a gap row with every name, after a 2 s statement timeout", async () => {
      const { p, history, statements, stats } = presence();
      p.connected(target, null);
      await p.drain();
      expect(history).toHaveLength(1);
      expect(history[0]?.[18]).toEqual(ALL);
      expect(history[0]?.[19]).toBe(true);
      const insert = statements.findIndex(isHistory);
      expect(statements[insert - 1]).toBe("SET LOCAL statement_timeout = '2s'");
      expect(stats.get("history_written")).toBe(1);
      expect(stats.get("history_gap")).toBe(1);
    });

    it("records nothing for a snapshot that changes only the battery", async () => {
      const { p, history } = presence();
      p.connected(target, null);
      p.snapshot(target, snapshot());
      await p.drain();
      const before = history.length;
      p.snapshot(target, snapshot({ battery: { socPercent: 40, charging: false, currentMa: 0 } }));
      await p.drain();
      expect(history).toHaveLength(before);
    });

    it("records a change row with only the changed names", async () => {
      const { p, history } = presence();
      p.connected(target, null);
      p.snapshot(target, snapshot({ activity: Activity.ACTIVITY_IDLE, runId: "" }));
      await p.drain();
      p.snapshot(target, snapshot({ activity: Activity.ACTIVITY_NAVIGATING, runId: "" }));
      await p.drain();
      const last = history.at(-1);
      expect(last?.[18]).toEqual(["activity"]);
      expect(last?.[19]).toBe(false);
    });

    it("writes a gap row after a failed history write", async () => {
      const { p, history, fail, stats } = presence();
      p.connected(target, null);
      await p.drain();
      fail.history = true;
      p.snapshot(target, snapshot());
      await p.drain();
      expect(stats.get("history_dropped")).toBe(1);
      p.snapshot(target, snapshot());
      await p.drain();
      const last = history.at(-1);
      expect(last?.[18]).toEqual(ALL);
      expect(last?.[19]).toBe(true);
      expect(stats.get("history_written")).toBe(2);
      expect(stats.get("history_gap")).toBe(2);
    });

    it("writes a gap row after a failed presence write, without counting a history drop", async () => {
      const { p, history, fail, stats } = presence();
      p.connected(target, null);
      await p.drain();
      const before = history.length;
      fail.presence = true;
      p.snapshot(target, snapshot());
      await p.drain();
      expect(history).toHaveLength(before);
      expect(stats.get("presence_dropped")).toBe(1);
      expect(stats.get("history_dropped")).toBe(0);
      p.snapshot(target, snapshot());
      await p.drain();
      expect(history.at(-1)?.[19]).toBe(true);
    });

    it("keeps the base over a failed renewal: an identical snapshot then writes presence only", async () => {
      const { p, sql, history, fail } = presence();
      p.connected(target, null);
      p.snapshot(target, snapshot());
      await p.drain();
      const rows = history.length;
      const upserts = sql.length;
      fail.presence = true;
      p.renew(target);
      await p.drain();
      p.snapshot(target, snapshot());
      await p.drain();
      expect(sql).toHaveLength(upserts + 1);
      expect(history).toHaveLength(rows);
    });

    it("sets connected on snapshot and renewal writes", async () => {
      const { p, sql, params } = presence();
      p.snapshot(target, snapshot());
      p.renew(target);
      await p.drain();
      expect(column(sql[0], params[0], "connected")).toBe(true);
      expect(column(sql[1], params[1], "connected")).toBe(true);
    });

    it("records nothing for a replaced stream's second connect", async () => {
      const { p, history } = presence();
      p.connected(target, null);
      await p.drain();
      p.connected({ ...target, connectionId: "c2" }, null);
      await p.drain();
      expect(history).toHaveLength(1);
    });

    it("records a move as a change row on site", async () => {
      const { p, history } = presence();
      p.connected(target, null);
      await p.drain();
      p.moved({ ...target, siteId: "5e000000-0000-4000-8000-000000000002" }, target.siteId);
      await p.drain();
      expect(history.at(-1)?.[18]).toEqual(["site"]);
    });

    it("drains only once a slow pending write has finished", async () => {
      let release: () => void = () => undefined;
      const table = presenceTable();
      const core = {
        tx: vi.fn((_ctx, fn: (q: unknown) => Promise<unknown>) =>
          fn({
            query: async (s: string, v: unknown[] = []) => {
              if (isUpsert(s)) await new Promise<void>((r) => (release = r));
              return table(s, v);
            },
            audit: vi.fn(),
            afterCommit: vi.fn(),
          }),
        ),
      } as unknown as CoreDb;
      const bus = { publish: vi.fn(() => Promise.resolve()), subscribe: vi.fn(), close: vi.fn() };
      const p = new DbPresence(core, bus, new Stats(), log, () => new Date(0));
      p.renew(target);
      let drained = false;
      const done = p.drain().then(() => (drained = true));
      await new Promise((r) => setTimeout(r, 20));
      expect(drained).toBe(false);
      release();
      await done;
      expect(drained).toBe(true);
    });
  });
});
