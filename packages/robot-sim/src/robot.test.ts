// SimRobot's StateSnapshot (F-08 target 34): it reports a Wi-Fi link at 80 %.
// F-10 (Technical Plan §11): the setters the dev fleet starts robots with,
// pauseRun(), and a guide robot's run in GUIDING.
import { afterEach, describe, expect, it } from "vitest";
import {
  Activity,
  ErrorReason,
  LinkType,
  MissionResult,
  type StateSnapshot,
} from "@humanagi/proto";
import type { SimRobot } from "./robot.js";
import type { TestLinkServer } from "./testing/server.js";
import { newRobot, startServer, until } from "./test/helpers.js";

let server: TestLinkServer | undefined;
let robot: SimRobot | undefined;
afterEach(async () => {
  await robot?.stop();
  await server?.close();
  robot = undefined;
  server = undefined;
});

describe("SimRobot's StateSnapshot", () => {
  it("reports its link as Wi-Fi with an 80 % signal", async () => {
    const s = await startServer();
    server = s.server;
    robot = newRobot(s.port);
    await robot.start();
    await until(() => s.server.transcript.some((e) => e.envelope?.state));
    const state = s.server.transcript.find((e) => e.envelope?.state)?.envelope?.state;
    expect(state?.link).toEqual({ type: LinkType.LINK_TYPE_WIFI, signalPercent: 80 });
  });
});

describe("SimRobot's setters (F-10)", () => {
  /** Starts a robot and returns a function that reads its latest snapshot. */
  async function started(opts: Parameters<typeof newRobot>[1] = {}) {
    const s = await startServer();
    server = s.server;
    robot = newRobot(s.port, opts);
    await robot.start();
    await until(() => s.server.transcript.some((e) => e.envelope?.state));
    const latest = (): StateSnapshot | undefined =>
      s.server.transcript.filter((e) => e.envelope?.state).at(-1)?.envelope?.state;
    return { robot, latest };
  }

  it("sets the battery and charging, and the link", async () => {
    const { robot: r, latest } = await started();
    r.setBattery(23.4, true);
    await until(() => latest()?.battery?.socPercent === 23);
    expect(latest()?.battery).toMatchObject({ socPercent: 23, charging: true });
    r.setLink(LinkType.LINK_TYPE_CELLULAR_4G, 35);
    await until(() => latest()?.link?.type === LinkType.LINK_TYPE_CELLULAR_4G);
    expect(latest()?.link).toEqual({ type: LinkType.LINK_TYPE_CELLULAR_4G, signalPercent: 35 });
  });

  it("enters maintenance with a reason, and leaves it to the previous activity", async () => {
    const { robot: r, latest } = await started();
    r.setActivity(Activity.ACTIVITY_CHARGING);
    r.setMaintenance("Lidar cleaning (synthetic)");
    await until(() => latest()?.activity === Activity.ACTIVITY_MAINTENANCE);
    expect(latest()).toMatchObject({
      maintenanceActive: true,
      maintenanceReason: "Lidar cleaning (synthetic)",
    });
    r.setMaintenance(null);
    await until(() => latest()?.activity === Activity.ACTIVITY_CHARGING);
    expect(latest()?.maintenanceReason).toBe("");
    expect(latest()?.battery?.charging).toBe(true);
  });

  it("latches an error with a new error_id and its reason, and clears it", async () => {
    const { robot: r, latest } = await started();
    r.latchError(ErrorReason.ERROR_REASON_POSITION_LOST, "Lost localization (synthetic)");
    await until(() => latest()?.activity === Activity.ACTIVITY_ERROR);
    const error = latest()?.error;
    expect(error).toMatchObject({
      reason: ErrorReason.ERROR_REASON_POSITION_LOST,
      message: "Lost localization (synthetic)",
      resetRequired: true,
    });
    expect(error?.errorId).toMatch(/^[0-9a-f-]{36}$/);
    r.clearError();
    await until(() => latest()?.activity === Activity.ACTIVITY_IDLE);
    expect(latest()?.error).toBeUndefined();
  });

  it("sets an activity without a run, and refuses one during a run", async () => {
    const { robot: r, latest } = await started({ waypointMs: 60_000 });
    r.setActivity(Activity.ACTIVITY_NAVIGATING);
    await until(() => latest()?.activity === Activity.ACTIVITY_NAVIGATING);
    r.setActivity(Activity.ACTIVITY_IDLE);
    r.startManualRun("example-mission.json");
    expect(() => r.setActivity(Activity.ACTIVITY_IDLE)).toThrow(/without a run/);
  });

  it("pauses a run on the robot, keeping the run", async () => {
    const { robot: r, latest } = await started({ waypointMs: 60_000 });
    r.startManualRun("example-mission.json");
    const runId = r.state.runId;
    r.pauseRun();
    await until(() => latest()?.activity === Activity.ACTIVITY_PAUSED);
    expect(latest()).toMatchObject({ paused: true, runId });
    expect(r.state.resumeTo).toBe(Activity.ACTIVITY_NAVIGATING);
    expect(() => r.pauseRun()).toThrow(/running, unpaused/);
  });

  it("runs a guide robot's mission in GUIDING with waypoint progress, and reports its end", async () => {
    const ended: MissionResult[] = [];
    const { robot: r, latest } = await started({
      role: "guide",
      waypointMs: 50,
      onRunEnded: (result) => ended.push(result),
    });
    r.startManualRun("example-mission.json");
    await until(() => latest()?.activity === Activity.ACTIVITY_GUIDING);
    await until(() => (latest()?.progress?.reachedWaypoints ?? 0) >= 1);
    expect(latest()?.activity).toBe(Activity.ACTIVITY_GUIDING);
    await until(() => ended.length === 1);
    expect(ended).toEqual([MissionResult.MISSION_RESULT_DONE]);
  });
});
