import { describe, expect, it } from "vitest";
import type { CoreDb, TenantContext } from "./core.js";
import type { Query, TxOptions } from "./audited-tx.js";
import {
  changedNames,
  DbError,
  recordEvent,
  recordStateChange,
  writePresence,
  writeTelemetry,
  type EventRow,
  type RecordedState,
} from "./robot-link.js";

const TENANT = "7e000000-0000-4000-8000-000000000001";
const ROBOT = "0b000000-0000-4000-8000-000000000001";
const SITE = "51000000-0000-4000-8000-000000000001";

type Respond = (sql: string, params: unknown[]) => object[];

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

/** The default answer: a presence row built from the INSERT's columns over the defaults. */
const presenceRow: Respond = (sql, params) => {
  if (!sql.startsWith("INSERT INTO app.robot_presence")) return [];
  const columns = /\(([^)]*)\) VALUES/.exec(sql)?.[1]?.split(", ") ?? [];
  const row: Record<string, unknown> = { ...PRESENCE_DEFAULTS };
  columns.forEach((column, i) => {
    if (column in row) row[column] = params[i];
  });
  return [row];
};

interface Call {
  ctx: TenantContext;
  options?: TxOptions;
  sql: string[];
  /** The first parameterised statement's parameters. */
  params: unknown[];
  /** Every statement of the transaction. */
  statements: { sql: string; params: unknown[] }[];
}

function recordingCore(respond: Respond = presenceRow): { core: CoreDb; calls: Call[] } {
  const calls: Call[] = [];
  const core = {
    tx: async <T>(ctx: TenantContext, fn: (q: Query) => Promise<T>, options?: TxOptions) => {
      const call: Call = {
        ctx,
        ...(options ? { options } : {}),
        sql: [],
        params: [],
        statements: [],
      };
      calls.push(call);
      const q: Query = {
        query: (sql: string, params?: unknown[]) => {
          call.sql.push(sql);
          call.statements.push({ sql, params: params ?? [] });
          if (call.params.length === 0 && params) call.params.push(...params);
          // A throw in respond becomes a rejection, as a failing statement is.
          return Promise.resolve().then(() => respond(sql, params ?? []) as never);
        },
        audit: () => ({ seq: 0n }),
        afterCommit: () => undefined,
        afterAudit: () => undefined,
      };
      return fn(q);
    },
  } as unknown as CoreDb;
  return { core, calls };
}

const IDLE: RecordedState = {
  siteId: SITE,
  connected: true,
  activity: "idle",
  maintenanceReason: null,
  paused: false,
  errorId: null,
  errorReason: null,
  errorMessage: null,
  errorResetRequired: null,
  runId: null,
  missionName: null,
  manualRun: false,
  missionResult: null,
  progressReached: null,
  progressTotal: null,
  progressUnit: null,
};

describe("writePresence", () => {
  it("writes with the one fixed exempt reason, as actor system", async () => {
    const { core, calls } = recordingCore();
    await writePresence(
      core,
      TENANT,
      { robotId: ROBOT, siteId: SITE, connected: true },
      { requestId: "robot-link:c1" },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options?.auditExempt).toBe("robot telemetry and presence");
    expect(calls[0]?.ctx.actor).toEqual({ kind: "system" });
    expect(calls[0]?.sql[0]).toContain(
      "INSERT INTO app.robot_presence (tenant_id, robot_id, site_id, connected)",
    );
    expect(calls[0]?.sql[0]).toContain(
      "site_id = EXCLUDED.site_id, connected = EXCLUDED.connected",
    );
  });

  it("writes the presence v2 columns by name, supported verbs as jsonb", async () => {
    const { core, calls } = recordingCore();
    await writePresence(
      core,
      TENANT,
      {
        robotId: ROBOT,
        siteId: SITE,
        supportedCommands: [{ verb: "reset", effect: "unspecified" }],
        allowedCommands: ["end_mission", "stop_request"],
        errorReason: "stop_request",
        errorMessage: "stopped",
        errorResetRequired: true,
        maintenanceReason: null,
        charging: false,
        missionName: "Route A",
        progressReached: 4,
        progressTotal: 9,
        progressUnit: "waypoint",
        stateChangedAt: new Date(0),
        agentKind: "shim",
      },
      { requestId: "r" },
    );
    const sql = calls[0]?.sql[0] ?? "";
    for (const column of [
      "supported_commands",
      "allowed_commands",
      "error_reason",
      "error_message",
      "error_reset_required",
      "maintenance_reason",
      "charging",
      "mission_name",
      "progress_reached",
      "progress_total",
      "progress_unit",
      "state_changed_at",
      "agent_kind",
    ]) {
      expect(sql).toContain(`${column} = EXCLUDED.${column}`);
    }
    expect(sql).toContain("$4::jsonb");
    expect(calls[0]?.params[2]).toBe(SITE);
    expect(calls[0]?.params[3]).toBe('[{"verb":"reset","effect":"unspecified"}]');
    expect(calls[0]?.params[4]).toEqual(["end_mission", "stop_request"]);
  });

  it("names only the columns given", async () => {
    const { core, calls } = recordingCore();
    await writePresence(
      core,
      TENANT,
      { robotId: ROBOT, siteId: SITE, lastSeenAt: new Date(0) },
      { requestId: "r" },
    );
    // The INSERT column list only: RETURNING names every recorded column (F-45).
    const insert = (calls[0]?.sql[0] ?? "").split(" ON CONFLICT")[0] ?? "";
    expect(insert).not.toContain("connected");
    expect(insert).toContain("last_seen_at");
  });

  it("returns the recorded state from RETURNING", async () => {
    const { core, calls } = recordingCore();
    const state = await writePresence(
      core,
      TENANT,
      { robotId: ROBOT, siteId: SITE, connected: true, activity: "idle" },
      { requestId: "r" },
    );
    expect(calls[0]?.sql[0]).toContain("RETURNING site_id, connected, activity");
    expect(state).toEqual(IDLE);
  });

  it("rejects with DbError and publishes nothing when the upsert returns no row", async () => {
    const { core } = recordingCore(() => []);
    const published: unknown[] = [];
    const bus = {
      publish: (event: unknown) => {
        published.push(event);
        return Promise.resolve();
      },
      subscribe: () => () => undefined,
      close: () => Promise.resolve(),
    };
    await expect(
      writePresence(core, TENANT, { robotId: ROBOT, siteId: SITE }, { requestId: "r", bus }),
    ).rejects.toBeInstanceOf(DbError);
    expect(published).toHaveLength(0);
  });

  it("publishes robot.state in the transaction when a bus is given", async () => {
    const { core } = recordingCore();
    const published: unknown[] = [];
    const bus = {
      publish: (event: unknown, tx: unknown) => {
        published.push({ event, inTx: tx !== undefined });
        return Promise.resolve();
      },
      subscribe: () => () => undefined,
      close: () => Promise.resolve(),
    };
    await writePresence(
      core,
      TENANT,
      { robotId: ROBOT, siteId: SITE, activity: "idle" },
      { requestId: "r", bus },
    );
    expect(published).toHaveLength(1);
    const [only] = published as { event: Record<string, unknown>; inTx: boolean }[];
    expect(only?.inTx).toBe(true);
    expect(only?.event).toMatchObject({
      type: "robot.state",
      tenantId: TENANT,
      siteId: SITE,
      robotId: ROBOT,
    });
  });
});

describe("changedNames", () => {
  it("lists the recorded names whose columns differ, in Technical Plan §2 order", () => {
    expect(changedNames(IDLE, { ...IDLE })).toEqual([]);
    expect(
      changedNames(IDLE, { ...IDLE, activity: "error", errorId: "e-9", errorReason: "other" }),
    ).toEqual(["activity", "error"]);
    expect(changedNames(IDLE, { ...IDLE, progressTotal: 3, progressReached: 0 })).toEqual([
      "progress",
    ]);
    // F-18b: a change of unit alone is a progress change.
    const counted = { ...IDLE, progressTotal: 9, progressReached: 4 };
    expect(
      changedNames({ ...counted, progressUnit: "waypoint" }, { ...counted, progressUnit: "step" }),
    ).toEqual(["progress"]);
  });
});

describe("recordStateChange", () => {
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
  ] as const;

  it("sets a 2 s statement timeout, then inserts one gap row with every name", async () => {
    const { core, calls } = recordingCore();
    await recordStateChange(core, TENANT, ROBOT, IDLE, {
      changed: ALL,
      gapBefore: true,
      requestId: "robot-link:c1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options?.auditExempt).toBe("robot telemetry and presence");
    const [timeout, insert] = calls[0]?.statements ?? [];
    expect(timeout?.sql).toBe("SET LOCAL statement_timeout = '2s'");
    expect(insert?.sql).toContain("INSERT INTO app.robot_state_changes");
    expect(insert?.sql).not.toContain("RETURNING");
    expect(insert?.params[0]).toBe(TENANT);
    expect(insert?.params[1]).toBe(ROBOT);
    expect(insert?.params[4]).toBe("idle");
    expect(insert?.sql).toContain("progress_unit");
    expect(insert?.params[17]).toBeNull();
    expect(insert?.params[18]).toEqual([...ALL]);
    expect(insert?.params[19]).toBe(true);
  });

  it("inserts a change row with only the changed names", async () => {
    const { core, calls } = recordingCore();
    await recordStateChange(core, TENANT, ROBOT, IDLE, {
      changed: ["activity"],
      gapBefore: false,
      requestId: "r",
    });
    const insert = calls[0]?.statements[1];
    expect(insert?.params[18]).toEqual(["activity"]);
    expect(insert?.params[19]).toBe(false);
  });

  it("rejects with DbError when the insert fails", async () => {
    const { core } = recordingCore((sql) => {
      if (sql.startsWith("INSERT INTO app.robot_state_changes")) {
        throw Object.assign(new Error("check"), { code: "23514" });
      }
      return [];
    });
    const failed = recordStateChange(core, TENANT, ROBOT, IDLE, {
      changed: ["activity"],
      gapBefore: false,
      requestId: "r",
    });
    await expect(failed).rejects.toBeInstanceOf(DbError);
    await expect(failed).rejects.toMatchObject({ code: "23514" });
  });
});

describe("recordEvent", () => {
  // Synthetic event (CLAUDE.md §5.2): no physical data.
  const ROW: EventRow = {
    robotId: ROBOT,
    siteId: SITE,
    time: new Date("2026-12-25T10:00:00.000Z"),
    receivedAt: new Date("2026-12-25T10:00:00.300Z"),
    receivedSeq: 42n,
    fromPreviousBoot: false,
    eventId: "9e000000-0000-4000-8000-000000000001",
    type: "waypoint_reached",
    runId: "run-1",
    nodeId: 7,
    nodeName: "node 7",
    captureId: null,
    reason: null,
    gapBefore: true,
  };
  const inserting: Respond = (sql) => (sql.startsWith("INSERT INTO app.robot_events") ? [{}] : []);

  it("sets a 2 s timeout, then one insert with the copy lookup, RETURNING 1 and casts", async () => {
    const { core, calls } = recordingCore(inserting);
    const result = await recordEvent(core, TENANT, ROW, { requestId: "robot-link:c1" });
    expect(result).toBe("inserted");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options?.auditExempt).toBe("robot telemetry and presence");
    const [timeout, insert] = calls[0]?.statements ?? [];
    expect(timeout?.sql).toBe("SET LOCAL statement_timeout = '2s'");
    expect(insert?.sql).toContain("INSERT INTO app.robot_events");
    expect(insert?.sql).toContain("WHERE NOT EXISTS");
    expect(insert?.sql).toContain("INTERVAL '8 days'");
    expect(insert?.sql).toContain("RETURNING 1");
    expect(insert?.sql).toContain("$6::bigint");
    expect(insert?.params).toEqual([
      TENANT,
      ROBOT,
      SITE,
      ROW.time,
      ROW.receivedAt,
      "42",
      false,
      ROW.eventId,
      "waypoint_reached",
      "run-1",
      7,
      "node 7",
      null,
      null,
      true,
    ]);
  });

  it("resolves duplicate when the statement returns no row", async () => {
    const { core } = recordingCore(() => []);
    expect(await recordEvent(core, TENANT, ROW, { requestId: "r" })).toBe("duplicate");
  });

  it("rejects with DbError when the insert fails", async () => {
    const { core } = recordingCore((sql) => {
      if (sql.startsWith("INSERT INTO app.robot_events")) {
        throw Object.assign(new Error("check"), { code: "23514" });
      }
      return [];
    });
    const failed = recordEvent(core, TENANT, ROW, { requestId: "r" });
    await expect(failed).rejects.toBeInstanceOf(DbError);
    await expect(failed).rejects.toMatchObject({ code: "23514" });
  });
});

describe("writeTelemetry", () => {
  it("inserts every row in one statement, with the fixed exempt reason", async () => {
    const { core, calls } = recordingCore();
    await writeTelemetry(
      core,
      TENANT,
      [
        { robotId: ROBOT, siteId: SITE, time: new Date(0), frame: "map", xM: 1, yM: 2 },
        { robotId: ROBOT, siteId: SITE, time: new Date(1000), frame: "unknown" },
      ],
      { requestId: "robot-link:sampler" },
    );
    expect(calls).toHaveLength(1);
    // F-14a: the site goes in its own column, one array parameter like the rest.
    expect(calls[0]?.sql[0]).toContain("signal_percent, site_id)");
    expect(calls[0]?.params[16]).toEqual([SITE, SITE]);
    expect(calls[0]?.options?.auditExempt).toBe("robot telemetry and presence");
    expect(calls[0]?.sql).toHaveLength(1);
    expect(calls[0]?.sql[0]).toContain("ON CONFLICT DO NOTHING");
  });

  it("writes nothing for no rows", async () => {
    const { core, calls } = recordingCore();
    expect(await writeTelemetry(core, TENANT, [], { requestId: "r" })).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe("DbError", () => {
  it("keeps the SQLSTATE or Node code of its cause", () => {
    expect(new DbError("x", { cause: Object.assign(new Error("y"), { code: "28P01" }) }).code).toBe(
      "28P01",
    );
    expect(
      new DbError("x", { cause: Object.assign(new Error("y"), { code: "ECONNREFUSED" }) }).code,
    ).toBe("ECONNREFUSED");
    expect(new DbError("x", { cause: new Error("no code") }).code).toBeUndefined();
  });
});
