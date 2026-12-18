// The dev fleet (F-10, Technical Plan §11): a scene run against a
// TestLinkServer reaches every activity, and the never-started robot never
// connects. Synthetic robot IDs and certificates (CLAUDE.md §5.2).
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  it("reads the dev fleet scene: 12 robots, one never started", () => {
    const scene = readScene(DEV_FLEET_SCENE);
    expect(scene.robots).toHaveLength(12);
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
    expect(hellos.size).toBe(11);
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
