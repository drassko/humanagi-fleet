// F-08 CUJ 5 and ADR-0045: PostgreSQL stops for 2 minutes (LINK_OUTAGE_MS).
// The robots stay connected; a robot's answer to a command sent before the
// outage is buffered in robot-link's memory and written when PostgreSQL
// returns, with its audit row. The database clients are closed before the stop
// and opened again after it, because a client whose server goes away throws.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ErrorReason } from "@humanagi/proto";
import type { SimRobot } from "@humanagi/robot-sim";
import {
  clients,
  commandAudit,
  commandRow,
  docker,
  eventRows,
  onlineRobots,
  operator,
  robotLinkLogs,
  seedFleet,
  simRobot,
  sleep,
  stateChanges,
  syntheticMission,
  until,
  type Clients,
  type Fleet,
  type Operator,
} from "./support.js";

const OUTAGE_MS = Number(process.env["LINK_OUTAGE_MS"] ?? "120000");
// The run lasts about 20 s, so it ends well inside the outage.
const MISSION = syntheticMission("outage.json", 10);
const WAYPOINT_MS = 2_000;

let c: Clients;
let fleet: Fleet;
let op: Operator;
const sims: SimRobot[] = [];

beforeAll(async () => {
  c = await clients();
  fleet = await seedFleet(c, 3, "outage");
  op = await operator(c, fleet);
  for (const r of fleet.robots) {
    sims.push(
      simRobot(r, {
        inventory: [{ name: MISSION.name, content: MISSION.content }],
        waypointMs: WAYPOINT_MS,
      }),
    );
  }
  await Promise.all(sims.map((s) => s.start()));
  const ids = fleet.robots.map((r) => r.robotId);
  await until(async () => (await onlineRobots(c.superuser, ids)).size === ids.length, 20_000);
});

afterAll(async () => {
  await Promise.all(sims.map((s) => s.stop()));
  await c?.close();
});

/** Retries until PostgreSQL accepts connections again, then opens the clients. */
async function reopen(): Promise<Clients> {
  for (;;) {
    try {
      return await clients();
    } catch {
      await sleep(1_000);
    }
  }
}

describe("a 2-minute PostgreSQL stop (CUJ 5)", () => {
  it("keeps the robots connected and records the answers buffered meanwhile", async () => {
    const [r] = fleet.robots;
    if (!r) throw new Error("no robot");
    const ids = fleet.robots.map((x) => x.robotId);
    const res = await op.post(r, {
      verb: "dispatch",
      revision: MISSION.sha256,
      dispatch: { missionName: MISSION.name, runId: randomUUID() },
    });
    expect(res.status).toBe(202);
    const id = res.body["commandId"] as string;
    await until(async () => (await commandRow(c.superuser, id))?.state === "accepted", 10_000);

    await c.close();
    c = undefined as unknown as Clients; // closed: afterAll must not close it again
    const stoppedAt = new Date().toISOString();
    docker("stop", "postgres");
    const downAt = new Date();
    try {
      await sleep(OUTAGE_MS);
    } finally {
      docker("start", "postgres");
    }
    c = await reopen();

    // The run ended during the outage; its COMPLETED answer was buffered.
    await until(async () => (await commandRow(c.superuser, id))?.state === "completed", 30_000);
    const audit = await commandAudit(c.superuser, fleet.tenantId, id);
    expect(audit.map((a) => [a.stage, a.actor_kind, a.correlates])).toEqual([
      ["requested", "person", false],
      ["accepted", "robot", true],
      ["completed", "robot", true],
    ]);

    const logs = robotLinkLogs(stoppedAt);
    // No robot was disconnected by robot-link while the database was down.
    expect(
      logs.filter(
        (l) => l["event"] === "robot_link.disconnected" && ids.includes(l["robot_id"] as string),
      ),
    ).toEqual([]);
    // The list goes stale 60 s after the last load (logged at error level).
    if (OUTAGE_MS > 90_000) {
      expect(logs.some((l) => l["event"] === "robot_link.cache.stale")).toBe(true);
    }
    expect(logs.some((l) => l["event"] === "audit.outcome.unrecorded")).toBe(false);
    // Normal service resumes: presence is written again.
    await until(async () => (await onlineRobots(c.superuser, ids)).size === ids.length, 30_000);

    // F-45 CUJ 3: each robot's first state-change row after the outage is a gap
    // row. The dispatched robot's run snapshots failed during it. An idle robot's
    // 30 s lease renewal failed and cleared robot-link's copy of its snapshot, so
    // its next snapshot (every 5 s) was written, failed, and deleted its base:
    // asserted only when the outage outlasts a renewal, a snapshot and a margin
    // (30 s + 5 s + 5 s).
    const firstAfter = async (robotId: string) =>
      (await stateChanges(c.superuser, robotId)).find((row) => row.time > downAt);
    const checked = OUTAGE_MS > 40_000 ? fleet.robots : [r];
    for (const robot of checked) {
      try {
        await until(async () => (await firstAfter(robot.robotId)) !== undefined, 30_000);
      } catch (err) {
        // CI keeps only the tail of the stack's logs: say here what the robot's history and
        // robot-link's warnings were, per robot, when this wait runs out.
        const warned: Record<string, number> = {};
        for (const l of robotLinkLogs(stoppedAt)) {
          if (l["level"] !== "warn" && l["level"] !== "error") continue;
          const robotId = typeof l["robot_id"] === "string" ? l["robot_id"].slice(0, 8) : "";
          const key = `${typeof l["event"] === "string" ? l["event"] : "?"} ${robotId}`;
          warned[key] = (warned[key] ?? 0) + 1;
        }
        const history = await Promise.all(
          fleet.robots.map(async (x) => ({
            robot: x.robotId.slice(0, 8),
            dispatched: x.robotId === r.robotId,
            rows: (await stateChanges(c.superuser, x.robotId)).map((row) => ({
              time: row.time.toISOString(),
              gap: row.gapBefore,
              changed: row.changed,
            })),
          })),
        );
        console.error(
          JSON.stringify({ waitingFor: robot.robotId.slice(0, 8), downAt, warned, history }),
        );
        throw err;
      }
      expect((await firstAfter(robot.robotId))?.gapBefore, robot.robotId).toBe(true);
    }

    // F-46 CUJ 4: the dispatched run was accepted before the database stopped and
    // ended during the outage (its COMPLETED answer was buffered), so its
    // waypoint and mission-finished events arrived inside the outage, and at
    // least one write failed. Writes that were still waiting for a pool
    // connection when the database came back succeed (the wait has no limit;
    // Technical Plan §6), so the robot's next stored event after a failure may be
    // one of those. Either way, some event received after the stop carries the
    // gap. An error raised after the outage makes sure one is stored. Not gated
    // on OUTAGE_MS, unlike the idle-robot check above.
    expect(
      logs.some((l) => l["event"] === "robot_link.event.dropped" && l["robot_id"] === r.robotId),
    ).toBe(true);
    sims[0]?.latchError(ErrorReason.ERROR_REASON_STOP_REQUEST, "after the outage");
    const since = async () =>
      (await eventRows(c.superuser, r.robotId)).filter((row) => row.receivedAt > downAt);
    await until(async () => (await since()).some((row) => row.type === "error_raised"), 20_000);
    expect((await since()).some((row) => row.gapBefore)).toBe(true);
  });
});
