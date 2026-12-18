// F-08 Goals 4 and 5 at full size (§13): 200 robots sending 5 poses a second.
// Pose events reach api's subscriber at ROBOT_POSE_EVENT_HZ (1 by default) and
// never above the install's notification budget (400 a second); telemetry is
// written at one row per robot per second (190–210 rows a second).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SimRobot } from "@humanagi/robot-sim";
import type { PgLiveBus } from "@humanagi/db";
import type { LiveEvent } from "@humanagi/shared/live";
import {
  clients,
  liveEvents,
  onlineRobots,
  seedFleet,
  simRobot,
  sleep,
  until,
  type Clients,
  type Fleet,
} from "./support.js";

const COUNT = Number(process.env["LINK_STORM_ROBOTS"] ?? "200");
const BUDGET = 400;
const WINDOW_S = 10;

let c: Clients;
let fleet: Fleet;
let live: { events: { at: number; event: LiveEvent }[]; bus: PgLiveBus };
const sims: SimRobot[] = [];

beforeAll(async () => {
  c = await clients();
  fleet = await seedFleet(c, COUNT, "scale");
  live = await liveEvents();
  for (const r of fleet.robots) sims.push(simRobot(r, { positionHz: 5 }));
  await Promise.all(sims.map((s) => s.start()));
  const ids = fleet.robots.map((r) => r.robotId);
  await until(async () => (await onlineRobots(c.superuser, ids)).size === ids.length, 60_000);
  await sleep(3_000); // every robot has sent poses for a few seconds
});

afterAll(async () => {
  await Promise.all(sims.map((s) => s.stop()));
  await live.bus.close();
  await c.close();
});

describe(`${COUNT} robots at 5 Hz`, () => {
  it("publish pose events within the budget, and store one telemetry row per robot per second", async () => {
    const ids = new Set(fleet.robots.map((r) => r.robotId));
    const start = await c.superuser.query<{ t: Date }>("SELECT now() AS t");
    const t0 = start.rows[0]?.t ?? new Date();
    const from = Date.now();
    await sleep(WINDOW_S * 1_000);
    const to = Date.now();

    // Pose events: per-second counts at api's subscriber.
    const perSecond = new Map<number, number>();
    let total = 0;
    for (const { at, event } of live.events) {
      if (at < from || at >= to || event.type !== "robot.pose" || !ids.has(event.robotId ?? ""))
        continue;
      total += 1;
      const s = Math.floor((at - from) / 1000);
      perSecond.set(s, (perSecond.get(s) ?? 0) + 1);
    }
    expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(BUDGET);
    const rate = total / WINDOW_S;
    expect(rate).toBeGreaterThanOrEqual(COUNT * 0.95);
    expect(rate).toBeLessThanOrEqual(COUNT * 1.05);

    // Telemetry: rows sampled inside the window. robot-link writes each second's
    // samples on its next 1 s tick, timestamped with the pose's time, so the
    // window's last second lands up to a tick after it ends: wait two ticks
    // before counting (the count was 9 of 10 seconds when it ran at once).
    await sleep(2_000);
    const rows = await c.superuser.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM app.telemetry_samples
       WHERE tenant_id = $1 AND time >= $2 AND time < $2 + make_interval(secs => $3)`,
      [fleet.tenantId, t0, WINDOW_S],
    );
    const perS = Number(rows.rows[0]?.n) / WINDOW_S;
    expect(perS).toBeGreaterThanOrEqual(COUNT * 0.95);
    expect(perS).toBeLessThanOrEqual(COUNT * 1.05);
  });
});
