import { describe, expect, it, vi } from "vitest";
import { Activity, LinkType, MissionResult, type StateSnapshot } from "@humanagi/proto";
import type { CoreDb } from "@humanagi/db";
import { createLogger } from "@humanagi/shared";
import { DbPresence, LEASE_MS, snapshotFields } from "./presence.js";
import { Stats } from "./stats.js";

const RUN = "3f000000-0000-4000-8000-000000000001";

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
    });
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

  function presence() {
    const sql: string[] = [];
    const exempt: (string | undefined)[] = [];
    const core = {
      tx: vi.fn(
        async (_ctx, fn: (q: unknown) => Promise<void>, opts?: { auditExempt?: string }) => {
          exempt.push(opts?.auditExempt);
          await fn({
            query: (s: string) => (sql.push(s), Promise.resolve([])),
            audit: vi.fn(),
            afterCommit: vi.fn(),
          });
        },
      ),
    } as unknown as CoreDb;
    const bus = { publish: vi.fn(() => Promise.resolve()), subscribe: vi.fn(), close: vi.fn() };
    const p = new DbPresence(core, bus, new Stats(), log, () => new Date(0));
    return { p, sql, bus, exempt };
  }

  it("writes a snapshot only when a presence field changes, publishing robot.state", async () => {
    const { p, sql, bus } = presence();
    p.snapshot(target, snapshot());
    p.snapshot(target, snapshot());
    p.snapshot(target, snapshot({ paused: true }));
    await vi.waitFor(() => expect(sql).toHaveLength(2));
    expect(bus.publish).toHaveBeenCalledTimes(2);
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
});
