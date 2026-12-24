// F-08 CUJ 6: robot-link restarts with commands pending. The robots reconnect
// within 60 s; presence left connected is reset at start-up; the commands
// queued while robot-link was down are offered on the new streams.
// (A robot answering a re-offer from memory, R5, is F-06's CUJ 4, covered
// against TestLinkServer: through api the platform cannot lose an answer.)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SimRobot } from "@humanagi/robot-sim";
import {
  clients,
  commandRow,
  docker,
  onlineRobots,
  operator,
  robotLinkLogs,
  seedFleet,
  simRobot,
  stateChanges,
  until,
  type Clients,
  type Fleet,
  type Operator,
} from "./support.js";

const COUNT = Number(process.env["LINK_STORM_ROBOTS"] ?? "200");

let c: Clients;
let fleet: Fleet;
let op: Operator;
const sims: SimRobot[] = [];

beforeAll(async () => {
  c = await clients();
  fleet = await seedFleet(c, COUNT, "restart");
  op = await operator(c, fleet);
  for (const r of fleet.robots) sims.push(simRobot(r));
  await Promise.all(sims.map((s) => s.start()));
  const ids = fleet.robots.map((r) => r.robotId);
  await until(async () => (await onlineRobots(c.superuser, ids)).size === ids.length, 60_000);
});

afterAll(async () => {
  await Promise.all(sims.map((s) => s.stop()));
  await c.close();
});

describe("a restart with 3 commands pending (CUJ 6)", () => {
  it("resets presence, reconnects every robot within 60 s and delivers the commands", async () => {
    const ids = fleet.robots.map((r) => r.robotId);
    const pending = fleet.robots.slice(0, 3);
    // Before the stop: the graceful stop writes the close rows (F-45 CUJ 4).
    const beforeStop = new Date();
    docker("stop", "robot-link");
    const stoppedAt = new Date().toISOString();
    const posted: string[] = [];
    for (const r of pending) {
      const res = await op.post(r, { verb: "stop_request", ttlMs: 60_000 });
      expect(res.status).toBe(202);
      posted.push(res.body["commandId"] as string);
    }
    for (const id of posted) expect((await commandRow(c.superuser, id))?.state).toBe("queued");
    docker("start", "robot-link");
    const took = await until(
      async () => (await onlineRobots(c.superuser, ids)).size === ids.length,
      60_000,
    );
    expect(took).toBeLessThan(60_000);
    const reset = robotLinkLogs(stoppedAt).find((l) => l["event"] === "robot_link.presence_reset");
    expect(reset).toBeDefined();
    for (const id of posted) {
      await until(async () => (await commandRow(c.superuser, id))?.state === "completed", 20_000);
    }

    // F-45 CUJ 4: since just before the stop, each robot has a gap row on its
    // reconnect, as the new process holds no comparison base. Before it come only
    // change rows: any the robot reported in the moment before the stop, then its
    // close row (changed = {connected}) if the graceful stop drained it; a close
    // cut off by the 8 s stop deadline is simply missing. Both are waited for: the
    // history row commits after presence says online.
    const after = async (robotId: string) =>
      (await stateChanges(c.superuser, robotId)).filter((row) => row.time > beforeStop);
    await until(async () => {
      for (const id of ids) {
        if (!(await after(id)).some((row) => row.gapBefore && row.connected)) return false;
      }
      return true;
    }, 30_000);
    let drained = 0;
    let lastClose = 0;
    for (const id of ids) {
      const rows = await after(id);
      const gap = rows.findIndex((row) => row.gapBefore);
      expect(rows[gap], id).toMatchObject({ connected: true, gapBefore: true });
      const before = rows.slice(0, gap);
      const close = before.at(-1);
      if (close && !close.connected) {
        expect(close, id).toMatchObject({ changed: ["connected"], gapBefore: false });
        drained += 1;
        lastClose = Math.max(lastClose, close.time.getTime());
      }
      // Nothing else before the gap says disconnected.
      expect(
        before.slice(0, -1).some((row) => !row.connected),
        id,
      ).toBe(false);
    }
    // The robots sent stop_request latch an error on reconnect: some row says so.
    for (const r of pending) {
      await until(async () => (await after(r.robotId)).some((row) => row.errorId !== null), 20_000);
    }
    const stopping = robotLinkLogs(beforeStop.toISOString()).find(
      (l) => l["event"] === "robot_link.stopping",
    );
    const drainMs = stopping && lastClose ? lastClose - Date.parse(String(stopping["time"])) : null;
    // For the build notes (information only; no limit).
    console.info(
      `F-45 restart: ${drained}/${ids.length} robots had a close row; drain ${drainMs ?? "?"} ms`,
    );
  });
});
