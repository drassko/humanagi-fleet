// F-45 (design docs/designs/F-45-state-change-recording.md, ADR-0052): robot-link
// records each robot's state changes in app.robot_state_changes. A synthetic
// robot (CLAUDE.md §5.2) walks through a sequence of changes against the real
// robot-link; then robot-link is killed (a crash, CUJ 6), and each robot's next
// row is a gap row.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Activity, ErrorReason } from "@humanagi/proto";
import type { SimRobot } from "@humanagi/robot-sim";
import {
  clients,
  docker,
  onlineRobots,
  seedFleet,
  simRobot,
  sleep,
  stateChanges,
  until,
  type Clients,
  type StateChangeRow,
} from "./support.js";

let c: Clients;
const sims: SimRobot[] = [];

beforeAll(async () => {
  c = await clients();
});

afterAll(async () => {
  await Promise.all(sims.map((s) => s.stop()));
  await c.close();
});

describe("a robot's state changes (F-45)", () => {
  it("records one row per change, a gap row first, and no row for an unchanged reconnect", async () => {
    const fleet = await seedFleet(c, 1, "state-changes");
    const [robot] = fleet.robots;
    if (!robot) throw new Error("no robot");
    const sim = simRobot(robot);
    sims.push(sim);
    const rows = () => stateChanges(c.superuser, robot.robotId);
    /** Waits for the robot's row count to reach `n`, then returns the newest row. */
    const nth = async (n: number): Promise<StateChangeRow> => {
      await until(async () => (await rows()).length >= n, 20_000);
      const all = await rows();
      expect(all).toHaveLength(n);
      const last = all.at(-1);
      if (!last) throw new Error("no row");
      return last;
    };

    // 1. The first row is a gap row saying connected. The connect is normally
    // written first and the first snapshot's row follows; either way, some row
    // then carries the activity (Technical Plan §4).
    await sim.start();
    // The robot is online first. Right after the outage test's PostgreSQL stop,
    // robot-link's listener may still be in its reconnect backoff (up to 30 s)
    // and miss this robot's robot.certificate.changed; the reconnect's gap
    // reload, or the regular one, lets it in within 60 s (F-08 §7).
    await until(async () => (await onlineRobots(c.superuser, [robot.robotId])).size === 1, 60_000);
    await until(async () => (await rows()).some((r) => r.activity !== null), 20_000);
    const start = await rows();
    expect(start[0]).toMatchObject({ connected: true, gapBefore: true });
    let count = start.length;

    // 2. An activity change.
    sim.setActivity(Activity.ACTIVITY_CHARGING);
    expect(await nth(++count)).toMatchObject({ changed: ["activity"], gapBefore: false });

    // 3. An error latched with no run (nothing to abort); the simulator also
    // reports the ERROR activity.
    sim.latchError(ErrorReason.ERROR_REASON_STOP_REQUEST, "test fault");
    expect(await nth(++count)).toMatchObject({ changed: ["activity", "error"], gapBefore: false });

    // 4. The error cleared; the simulator goes back to IDLE.
    sim.clearError();
    expect(await nth(++count)).toMatchObject({
      changed: ["activity", "error"],
      errorId: null,
      gapBefore: false,
    });

    // 5. The link drops: a close row.
    sim.offlineFor(5_000);
    expect(await nth(++count)).toMatchObject({
      changed: ["connected"],
      connected: false,
      gapBefore: false,
    });

    // 6. The reconnect after the hold: a change row on connected, and nothing for
    // the first snapshot after it (one snapshot interval plus 1 s later).
    expect(await nth(++count)).toMatchObject({
      changed: ["connected"],
      connected: true,
      gapBefore: false,
    });
    await sleep(6_000);
    expect(await rows()).toHaveLength(count);
  });

  it("makes each robot's next row a gap row after a crash (CUJ 6)", async () => {
    const fleet = await seedFleet(c, 3, "crash");
    const crashSims = fleet.robots.map((r) => simRobot(r));
    sims.push(...crashSims);
    await Promise.all(crashSims.map((s) => s.start()));
    const ids = fleet.robots.map((r) => r.robotId);
    for (const id of ids) {
      await until(
        async () => (await stateChanges(c.superuser, id)).some((r) => r.gapBefore),
        20_000,
      );
    }

    const killedAt = new Date();
    docker("kill", "robot-link");
    docker("start", "robot-link");
    await until(async () => (await onlineRobots(c.superuser, ids)).size === ids.length, 60_000);

    for (const id of ids) {
      const after = async () =>
        (await stateChanges(c.superuser, id)).filter((r) => r.time > killedAt);
      await until(async () => (await after()).some((r) => r.gapBefore && r.connected), 20_000);
      const rows = await after();
      const gap = rows.findIndex((r) => r.gapBefore && r.connected);
      // A crash writes no close: nothing says disconnected before the gap row.
      expect(
        rows.slice(0, gap).some((r) => !r.connected),
        id,
      ).toBe(false);
    }
  });
});
