import { describe, expect, it } from "vitest";
import type { CoreDb, TenantContext } from "./core.js";
import type { Query, TxOptions } from "./audited-tx.js";
import { DbError, writePresence, writeTelemetry } from "./robot-link.js";

const TENANT = "7e000000-0000-4000-8000-000000000001";
const ROBOT = "0b000000-0000-4000-8000-000000000001";
const SITE = "51000000-0000-4000-8000-000000000001";

function recordingCore(): {
  core: CoreDb;
  calls: { ctx: TenantContext; options?: TxOptions; sql: string[]; params: unknown[] }[];
} {
  const calls: { ctx: TenantContext; options?: TxOptions; sql: string[]; params: unknown[] }[] = [];
  const core = {
    tx: async <T>(ctx: TenantContext, fn: (q: Query) => Promise<T>, options?: TxOptions) => {
      const call = {
        ctx,
        ...(options ? { options } : {}),
        sql: [] as string[],
        params: [] as unknown[],
      };
      calls.push(call);
      const q: Query = {
        query: (sql: string, params?: unknown[]) => {
          call.sql.push(sql);
          if (call.params.length === 0 && params) call.params.push(...params);
          return Promise.resolve([]);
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
        stateChangedAt: new Date(0),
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
      "state_changed_at",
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
    expect(calls[0]?.sql[0]).not.toContain("connected");
    expect(calls[0]?.sql[0]).toContain("last_seen_at");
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
