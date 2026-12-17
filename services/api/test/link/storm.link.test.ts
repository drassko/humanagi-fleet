// F-08 Goal 6 and CUJ 6: 200 robots reconnect at once after robot-link restarts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SimRobot } from "@humanagi/robot-sim";
import {
  clients,
  docker,
  onlineRobots,
  robotLinkLogs,
  seedFleet,
  simRobot,
  until,
  type Clients,
  type Fleet,
} from "./support.js";

const COUNT = Number(process.env["LINK_STORM_ROBOTS"] ?? "200");
let c: Clients;
let fleet: Fleet;
const robots: SimRobot[] = [];

beforeAll(async () => {
  c = await clients();
  fleet = await seedFleet(c, COUNT, "storm");
});

afterAll(async () => {
  await Promise.all(robots.map((r) => r.stop()));
  await c.close();
});

describe(`${COUNT} robots`, () => {
  it("all connect, then all reconnect within 60 s after robot-link restarts", async () => {
    const ids = fleet.robots.map((r) => r.robotId);
    for (const r of fleet.robots) robots.push(simRobot(r));
    await Promise.all(robots.map((r) => r.start()));
    await until(async () => (await onlineRobots(c.superuser, ids)).size === COUNT, 60_000);

    const since = new Date().toISOString();
    docker("restart", "robot-link");
    // At start-up robot-link marks every row disconnected; then the robots return.
    await until(async () => (await onlineRobots(c.superuser, ids)).size < COUNT, 30_000);
    const took = await until(
      async () => (await onlineRobots(c.superuser, ids)).size === COUNT,
      90_000,
    );
    expect(took).toBeLessThan(60_000);

    // No error after the restart (level 50 and above), other than none expected.
    const errors = robotLinkLogs(since).filter((l) => Number(l["level"]) >= 50);
    expect(errors).toEqual([]);

    // The database connections stay within robot-link's budget (F-08 §13): pool 6 + 3.
    const conns = await c.superuser.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM pg_stat_activity WHERE usename = 'humanagi_robot_link'",
    );
    expect(Number(conns.rows[0]?.n)).toBeLessThanOrEqual(9);
  });
});
