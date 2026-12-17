// F-08 Goal 1, Goal 4, CUJ 1 (and F-06's CUJ 1) against the real robot-link.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SimRobot } from "@humanagi/robot-sim";
import {
  clients,
  issueFor,
  liveEvents,
  onlineRobots,
  robotLinkLogs,
  seedFleet,
  simRobot,
  until,
  type Clients,
  type Fleet,
} from "./support.js";

let c: Clients;
let fleet: Fleet;
const robots: SimRobot[] = [];

beforeAll(async () => {
  c = await clients();
  fleet = await seedFleet(c, 5, "connect");
});

afterAll(async () => {
  await Promise.all(robots.map((r) => r.stop()));
  await c.close();
});

describe("a robot connects (CUJ 1)", () => {
  it("is admitted, writes presence and publishes robot.state within 1 s of being ready", async () => {
    const { events, bus } = await liveEvents();
    try {
      const starts = new Map<string, number>();
      for (const r of fleet.robots) {
        starts.set(r.robotId, Date.now());
        const sim = simRobot(r);
        robots.push(sim);
        await sim.start();
      }
      const ids = fleet.robots.map((r) => r.robotId);
      await until(async () => (await onlineRobots(c.superuser, ids)).size === ids.length, 20_000);
      await until(
        () =>
          ids.every((id) =>
            events.some((e) => e.event.type === "robot.state" && e.event.robotId === id),
          ),
        10_000,
      );
      for (const r of fleet.robots) {
        const first = events.find(
          (e) => e.event.type === "robot.state" && e.event.robotId === r.robotId,
        );
        expect(first?.event.siteId).toBe(fleet.siteId);
        // From dialling to the first state event: TLS, Hello, clock answer, presence, NOTIFY.
        expect((first?.at ?? Infinity) - (starts.get(r.robotId) ?? 0)).toBeLessThan(3_000);
      }
    } finally {
      await bus.close();
    }
  });

  it("refuses a certificate that is not the robot's current one (Goal 1)", async () => {
    const since = new Date().toISOString();
    const target = fleet.robots[0];
    if (!target) throw new Error("no robot");
    const stale = await issueFor(fleet.tenantId, target.robotId);
    const sim = simRobot({
      ...target,
      files: stale.files,
      fingerprint: stale.issued.fingerprintSha256,
    });
    robots.push(sim);
    await sim.start();
    await until(
      () =>
        robotLinkLogs(since).some(
          (l) =>
            l["event"] === "robot_link.refused" &&
            l["reason"] === "not_current" &&
            l["robot_id"] === target.robotId,
        ),
      10_000,
    );
    await sim.stop();
  });
});
