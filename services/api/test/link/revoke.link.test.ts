// F-08 Goal 2 and CUJ 4: a revoked robot is disconnected, within 2 s when
// robot.certificate.changed triggers the early reload, and within 60 s without it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SimRobot } from "@humanagi/robot-sim";
import { PgLiveBus } from "@humanagi/db";
import { dbConfig } from "../db/support/connections.js";
import {
  clients,
  onlineRobots,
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
  fleet = await seedFleet(c, 2, "revoke");
  for (const r of fleet.robots) {
    const sim = simRobot(r);
    robots.push(sim);
    await sim.start();
  }
  const ids = fleet.robots.map((r) => r.robotId);
  await until(async () => (await onlineRobots(c.superuser, ids)).size === ids.length, 20_000);
});

afterAll(async () => {
  await Promise.all(robots.map((r) => r.stop()));
  await c.close();
});

/** Ends a robot's current certificate, as F-07's revoke does. */
async function revoke(robotId: string): Promise<void> {
  await c.superuser.query(
    `WITH ended AS (
       UPDATE app.robot_certificates SET ended_at = now(), end_reason = 'revoked'
       WHERE robot_id = $1 AND ended_at IS NULL RETURNING robot_id)
     UPDATE app.robots SET current_certificate_id = NULL WHERE id = $1`,
    [robotId],
  );
}

describe("a certificate revoked while the robot is connected (CUJ 4)", () => {
  it("is cut off within 2 s when robot.certificate.changed is published", async () => {
    const [r] = fleet.robots;
    if (!r) throw new Error("no robot");
    const bus = new PgLiveBus(dbConfig("humanagi_api"), {
      applicationName: "humanagi-link-test-pub",
    });
    try {
      await revoke(r.robotId);
      await bus.publish({
        v: 1,
        type: "robot.certificate.changed",
        tenantId: r.tenantId,
        siteId: r.siteId,
        robotId: r.robotId,
        at: new Date().toISOString(),
      });
      const took = await until(
        async () => !(await onlineRobots(c.superuser, [r.robotId])).has(r.robotId),
        10_000,
      );
      expect(took).toBeLessThan(2_000);
    } finally {
      await bus.close();
    }
  });

  it("is cut off within 60 s by the regular reload", async () => {
    const r = fleet.robots[1];
    if (!r) throw new Error("no robot");
    await revoke(r.robotId);
    const took = await until(
      async () => !(await onlineRobots(c.superuser, [r.robotId])).has(r.robotId),
      65_000,
    );
    expect(took).toBeLessThan(60_000);
  });
});
