// The dev fleet (F-10, Technical Plan §11): a scene run against a
// TestLinkServer reaches every activity, and the never-started robot never
// connects; F-43: scripts are checked when the scene is read and stop with
// the fleet. Synthetic robot IDs and certificates (CLAUDE.md §5.2).
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Activity } from "@humanagi/proto";
import { readScene, runFleet, type RunningFleet } from "./fleet.js";
import type { TestLinkServer } from "./testing/server.js";
import { DEV_FLEET_SCENE, devFleetCerts, startServer, until } from "./test/helpers.js";

let certs: { dir: string; ids: Map<string, string> };
beforeAll(async () => {
  certs = await devFleetCerts();
});
afterAll(() => {
  rmSync(certs.dir, { recursive: true, force: true });
});

describe("readScene", () => {
  it("reads the dev fleet scene: 16 robots, one never started, four with scripts", () => {
    const scene = readScene(DEV_FLEET_SCENE);
    expect(scene.robots).toHaveLength(16);
    expect(scene.robots.filter((r) => r.script).map((r) => r.name)).toEqual([
      "SIM-13",
      "SIM-14",
      "SIM-15",
      "SIM-16",
    ]);
    // No drop or error before 60 s, so short test runs of the scene stay quiet.
    for (const r of scene.robots) {
      let t = 0;
      for (const step of r.script?.steps ?? []) {
        t += step.afterS;
        if (step.action.type === "offline" || step.action.type === "error") {
          expect(t, `${r.name}'s first ${step.action.type}`).toBeGreaterThanOrEqual(60);
          break;
        }
      }
    }
    expect(scene.robots.filter((r) => r.start === false).map((r) => r.name)).toEqual(["SIM-09"]);
    expect(scene.missionPath).toMatch(/example-mission\.json$/);
  });

  it("refuses an unknown state, role or error reason", () => {
    const bad = join(certs.dir, "bad.json");
    const scene = (robot: object) =>
      writeFileSync(bad, JSON.stringify({ mission: "m.json", robots: [robot] }));
    scene({ name: "X", model: "A2-W", role: "inspection", state: "dancing" });
    expect(() => readScene(bad)).toThrow(/unknown state/);
    scene({ name: "X", model: "A2-W", role: "pilot", state: "idle" });
    expect(() => readScene(bad)).toThrow(/unknown role/);
    scene({ name: "X", model: "A2-W", role: "inspection", state: "error", error: { reason: "x" } });
    expect(() => readScene(bad)).toThrow(/unknown error reason/);
    scene({
      name: "X",
      model: "A2-W",
      role: "inspection",
      state: "idle",
      script: { steps: [{ afterS: 1, do: "dance" }] },
    });
    expect(() => readScene(bad)).toThrow(/X: script step 1: unknown action dance/);
  });
});

describe("runFleet", () => {
  let server: TestLinkServer | undefined;
  let fleet: RunningFleet | undefined;
  afterAll(async () => {
    await fleet?.stop();
    await server?.close();
  });

  it("reaches every activity, and the never-started robot never connects", async () => {
    const s = await startServer();
    server = s.server;
    fleet = await runFleet({
      scene: readScene(DEV_FLEET_SCENE),
      target: `localhost:${s.port}`,
      certs: certs.dir,
      waypointMs: 150,
      captureMs: 150,
      log: () => undefined,
    });
    const seen = () =>
      new Set(
        s.server.transcript.flatMap((e) => (e.envelope?.state ? [e.envelope.state.activity] : [])),
      );
    const every = [
      Activity.ACTIVITY_IDLE,
      Activity.ACTIVITY_CHARGING,
      Activity.ACTIVITY_INSPECTING,
      Activity.ACTIVITY_GUIDING,
      Activity.ACTIVITY_NAVIGATING,
      Activity.ACTIVITY_PAUSED,
      Activity.ACTIVITY_ERROR,
      Activity.ACTIVITY_MAINTENANCE,
    ];
    await until(() => every.every((a) => seen().has(a)), 15_000, "every activity");
    const hellos = new Set(
      s.server.transcript.filter((e) => e.envelope?.hello).map((e) => e.robotId),
    );
    expect(hellos.size).toBe(15);
    expect(hellos.has(certs.ids.get("SIM-09") ?? "")).toBe(false);
    // A running robot starts its mission again when it ends.
    const sim03 = fleet.robots.get("SIM-03");
    const firstRun = sim03?.state.runId;
    await until(() => sim03?.state.runId !== firstRun, 15_000, "SIM-03's next run");
    // The paused robot stays paused after its first waypoint.
    expect(fleet.robots.get("SIM-07")?.state).toMatchObject({ activity: Activity.ACTIVITY_PAUSED });
    expect(fleet.robots.get("SIM-07")?.state.reached).toBeGreaterThanOrEqual(1);
  });
});

describe("runFleet's scripts (F-43)", () => {
  it("stop() cancels the scripts: steps fire before, none after", async () => {
    const s = await startServer();
    // A one-robot scene next to a copy of the mission, reusing SIM-01's files.
    const scenePath = join(certs.dir, "scripted.json");
    copyFileSync(
      join(dirname(DEV_FLEET_SCENE), "..", "example-mission.json"),
      join(certs.dir, "m.json"),
    );
    writeFileSync(
      scenePath,
      JSON.stringify({
        mission: "m.json",
        robots: [
          {
            name: "SIM-01",
            model: "A2-W",
            role: "inspection",
            state: "idle",
            script: { repeat: true, steps: [{ afterS: 0.2, do: "battery", percent: 50 }] },
          },
        ],
      }),
    );
    let steps = 0;
    const fleet = await runFleet({
      scene: readScene(scenePath),
      target: `localhost:${s.port}`,
      certs: certs.dir,
      log: () => undefined,
      onStep: () => {
        steps += 1;
      },
    });
    try {
      await until(() => steps >= 2, 5_000, "two steps");
      expect(fleet.robots.get("SIM-01")?.report.battery).toBe(50);
      await fleet.stop();
      const atStop = steps;
      await new Promise((r) => setTimeout(r, 1_000));
      expect(steps).toBe(atStop);
      expect(fleet.scripts.get("SIM-01")?.enabled).toBe(false);
    } finally {
      await fleet.stop();
      await s.server.close();
    }
  });
});
