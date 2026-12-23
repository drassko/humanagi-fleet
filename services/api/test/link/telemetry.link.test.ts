// F-08 build phase 4 (§9, CUJ 1's last step): a connected robot's poses are
// sampled into telemetry once a second, with the last snapshot's battery,
// activity and link carried forward; robot.pose events reach an api-side
// LiveBus subscriber on hf_live_pose at ROBOT_POSE_EVENT_HZ (1 by default);
// the state read returns the link and the latest sample's pose.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SimRobot } from "@humanagi/robot-sim";
import type { PgLiveBus } from "@humanagi/db";
import type { LiveEvent } from "@humanagi/shared/live";
import {
  clients,
  liveEvents,
  onlineRobots,
  operator,
  seedFleet,
  simRobot,
  sleep,
  until,
  type Clients,
  type Fleet,
  type Operator,
} from "./support.js";

let c: Clients;
let fleet: Fleet;
let op: Operator;
let sim: SimRobot;
let live: { events: { at: number; event: LiveEvent }[]; bus: PgLiveBus };

beforeAll(async () => {
  c = await clients();
  fleet = await seedFleet(c, 1, "telemetry");
  op = await operator(c, fleet);
  live = await liveEvents();
  const [r] = fleet.robots;
  if (!r) throw new Error("no robot");
  sim = simRobot(r, { positionHz: 5 });
  await sim.start();
  // 60 s: this file can run right after the outage test, when robot-link's event
  // listener reconnects with up to 30 s backoff and only then reloads the
  // certificate list that names this new robot (ADR-0045).
  await until(async () => (await onlineRobots(c.superuser, [r.robotId])).has(r.robotId), 60_000);
});

afterAll(async () => {
  await sim.stop();
  await live.bus.close();
  await c.close();
});

const robot = () => {
  const [r] = fleet.robots;
  if (!r) throw new Error("no robot");
  return r;
};

describe("telemetry and pose events", () => {
  it("samples one row a second, with the carried battery, activity and link", async () => {
    const r = robot();
    await sleep(5_000);
    const rows = await c.superuser.query<{
      time: Date;
      frame: string;
      battery_percent: number;
      activity: string;
      link_type: string;
      signal_percent: number;
    }>(
      `SELECT time, frame, battery_percent, activity, link_type, signal_percent
       FROM app.telemetry_samples WHERE robot_id = $1 ORDER BY time`,
      [r.robotId],
    );
    // The robot sends 5 poses a second; the sampler keeps one a second.
    expect(rows.rows.length).toBeGreaterThanOrEqual(3);
    expect(rows.rows.length).toBeLessThanOrEqual(8);
    expect(rows.rows.at(-1)).toMatchObject({
      frame: "map",
      battery_percent: 80,
      activity: "idle",
      link_type: "wifi",
      signal_percent: 80,
    });
  });

  it("publishes robot.pose about once a second, with the pose, to api's subscriber", async () => {
    const r = robot();
    const since = Date.now();
    await sleep(5_000);
    const poses = live.events.filter(
      (e) => e.at >= since && e.event.type === "robot.pose" && e.event.robotId === r.robotId,
    );
    expect(poses.length).toBeGreaterThanOrEqual(3);
    expect(poses.length).toBeLessThanOrEqual(7);
    expect(poses.at(-1)?.event).toMatchObject({
      tenantId: r.tenantId,
      siteId: r.siteId,
      // F-14a: a robot-sim started without --map-version reports none (0).
      pose: { frame: "map", mapVersion: 0, confidence: expect.closeTo(0.9, 5) as number },
    });
    expect(poses.at(-1)?.event.ageMs).toBeLessThan(2_000);
  });

  it("returns the link and the latest sample's pose from the state read", async () => {
    const state = await op.state(robot());
    expect(state).toMatchObject({
      online: true,
      link: { type: "wifi", signalPercent: 80 },
      pose: { frame: "map", mapVersion: 0 },
    });
    const at = Date.parse((state["pose"] as { at: string }).at);
    expect(Date.now() - at).toBeLessThan(5_000);
  });
});
