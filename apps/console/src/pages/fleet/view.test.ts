// Synthetic test data (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import { FLEET_ROBOTS, SERVER_TIME } from "./fixtures/synthetic/fleet";
import type { FleetRobot } from "./fleet-api";
import { ago, progressText, taskText, viewOf } from "./view";

const NOW = Date.parse(SERVER_TIME);
const robots = FLEET_ROBOTS as unknown as FleetRobot[];
const byName = (name: string) => {
  const r = robots.find((x) => x.name === name);
  if (r === undefined) throw new Error(name);
  return viewOf({ robot: r, offsetMs: 0 }, NOW);
};

describe("a robot's view (F-10 Technical Plan §7)", () => {
  it("shows the run with waypoint progress", () => {
    expect(byName("Q-03")).toMatchObject({
      status: "inspecting",
      task: "example-mission.json · waypoint 4 of 9",
      updated: "Updated 5 s ago",
    });
  });

  it("names the counter by its unit: steps where the robot counts steps (F-18b §7)", () => {
    expect(progressText({ reached: 4, total: 9, unit: "waypoint" })).toBe("waypoint 4 of 9");
    expect(progressText({ reached: 12, total: 60, unit: "step" })).toBe("step 12 of 60");
  });

  it("shows a never-connected robot Offline with no last seen", () => {
    expect(byName("Q-08")).toMatchObject({ status: "offline", task: "Never connected" });
    expect(byName("Q-08").lastSeen).toBeUndefined();
  });

  it("shows a robot whose lease ran out Offline, with its last message", () => {
    const v = byName("Q-10");
    expect(v.status).toBe("offline");
    expect(v.lastSeen?.toISOString()).toBe("2026-12-18T09:58:30.000Z");
  });

  it("puts the latched error's reason on the alert line, and the prompt over it", () => {
    expect(byName("Q-07").alert).toMatchObject({ tone: "error" });
    expect(byName("Q-07").alert?.text).toMatch(/^Position lost · \d\d:\d\d$/);
    expect(byName("Q-11").alert).toEqual({
      tone: "warning",
      text: "Stop not confirmed · send a new stop",
    });
  });

  it("names maintenance by its reason, and an idle robot ready", () => {
    expect(byName("H-09").task).toBe("Arm joint calibration");
    expect(byName("Q-01").task).toBe("Ready · no mission");
    expect(
      taskText(
        {
          ...robots[0],
          runId: "r",
          missionName: null,
          manualRun: true,
          progress: null,
        } as FleetRobot,
        "inspecting",
      ),
    ).toBe("Manual run");
  });

  it("says how long ago in seconds, then minutes", () => {
    expect(ago(4_900)).toBe("4 s ago");
    expect(ago(125_000)).toBe("2 min ago");
  });
});
