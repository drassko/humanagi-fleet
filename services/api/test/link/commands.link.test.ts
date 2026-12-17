// F-08 build phase 3: commands through api and the real robot-link to SimRobot.
// This design's CUJ 2 (stop, with the command latency of Goal 3) and CUJ 3
// (a command for an offline robot: delivered on reconnect, or expired unsent);
// F-06's CUJ 2 (a dispatch naming a changed mission file) and CUJ 5 (a reset
// after a stop, naming the latched error).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Activity } from "@humanagi/proto";
import type { SimRobot } from "@humanagi/robot-sim";
import {
  clients,
  commandAudit,
  commandRow,
  onlineRobots,
  operator,
  robotLinkLogs,
  seedFleet,
  simRobot,
  sleep,
  syntheticMission,
  until,
  type Clients,
  type Fleet,
  type LinkRobot,
  type Operator,
} from "./support.js";

let c: Clients;
let fleet: Fleet;
let op: Operator;
const sims = new Map<string, SimRobot>();
const MISSION = syntheticMission("line-3.json", 3);

beforeAll(async () => {
  c = await clients();
  fleet = await seedFleet(c, 3, "commands");
  op = await operator(c, fleet);
  for (const r of fleet.robots) {
    const sim = simRobot(r, {
      inventory: [{ name: MISSION.name, content: MISSION.content }],
      setup: { activity: Activity.ACTIVITY_INSPECTING },
    });
    sims.set(r.robotId, sim);
    await sim.start();
  }
  const ids = fleet.robots.map((r) => r.robotId);
  await until(async () => (await onlineRobots(c.superuser, ids)).size === ids.length, 20_000);
});

afterAll(async () => {
  await Promise.all([...sims.values()].map((s) => s.stop()));
  await c.close();
});

const robot = (i: number): LinkRobot => {
  const r = fleet.robots[i];
  if (!r) throw new Error(`no robot ${i}`);
  return r;
};

/** Waits until the command reaches `state`; returns the time taken in ms. */
const reaches = (id: string, state: string, timeoutMs = 10_000) =>
  until(async () => (await commandRow(c.superuser, id))?.state === state, timeoutMs);

describe("an operator stops a robot (CUJ 2), then resets it (F-06 CUJ 5)", () => {
  it("is queued, sent, accepted and completed, each with an audit row", async () => {
    const r = robot(0);
    const started = Date.now();
    const res = await op.post(r, { verb: "stop_request", stopRequest: { reason: "link test" } });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ state: "queued", ttlMs: 10_000 });
    const id = res.body["commandId"] as string;
    await reaches(id, "completed");
    const sent = robotLinkLogs(new Date(started - 1_000).toISOString()).find(
      (l) => l["event"] === "robot_link.command.sent" && l["command_id"] === id,
    );
    expect(sent).toBeDefined();
    const audit = await commandAudit(c.superuser, fleet.tenantId, id);
    expect(audit.map((a) => [a.stage, a.actor_kind])).toEqual([
      ["requested", "person"],
      ["accepted", "robot"],
      ["completed", "robot"],
    ]);
    expect(audit.slice(1).every((a) => a.correlates)).toBe(true);
    // The robot reports the latched error until a reset (rule 7).
    await until(async () => (await op.state(r))["activity"] === "error", 5_000);
  });

  it("delivers within 1 s of the request", async () => {
    const r = robot(1);
    const t0 = Date.now();
    const res = await op.post(r, { verb: "stop_request" });
    expect(res.status).toBe(202);
    // A stop request completes at once, so wait for any answer.
    const id = res.body["commandId"] as string;
    await until(async () => (await commandRow(c.superuser, id))?.state !== "queued", 5_000);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  // Goal 3's measure (NFR-03): from api committing a command to the robot's
  // answer being written, under 1 s at the 99th percentile of 100 commands,
  // with one rerun allowed on a shared CI runner. The rate limit is 30 a minute
  // per session, so four fresh sessions send 25 each.
  it("answers 100 commands under 1 s at the 99th percentile", { retry: 1 }, async () => {
    const r = robot(1); // latched in error by the test above: a stop is accepted at once
    // Fresh sessions: `op`'s own budget stays for the tests that follow.
    const sessions = [
      await op.another(),
      await op.another(),
      await op.another(),
      await op.another(),
    ];
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const s = sessions[i % sessions.length];
      if (!s) throw new Error("no session");
      const res = await s.post(r, { verb: "stop_request" });
      expect(res.status).toBe(202);
      ids.push(res.body["commandId"] as string);
    }
    await until(async () => {
      const n = await c.superuser.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM app.commands WHERE id = ANY($1::uuid[]) AND answered_at IS NOT NULL",
        [ids],
      );
      return n.rows[0]?.n === "100";
    }, 30_000);
    const lat = await c.superuser.query<{ ms: number }>(
      `SELECT extract(epoch FROM answered_at - created_at) * 1000 AS ms
         FROM app.commands WHERE id = ANY($1::uuid[]) ORDER BY 1`,
      [ids],
    );
    const p99 = Number(lat.rows[98]?.ms);
    expect(p99).toBeLessThan(1_000);
  });

  it("rejects a reset naming another error, and accepts one naming the latched error", async () => {
    const r = robot(0);
    const wrong = await op.post(r, {
      verb: "reset",
      revision: randomUUID(),
      reset: { areaConfirmedSafe: true },
    });
    await reaches(wrong.body["commandId"] as string, "rejected");
    expect((await commandRow(c.superuser, wrong.body["commandId"] as string))?.reject_reason).toBe(
      "revision_mismatch",
    );
    const errorId = (await op.state(r))["errorId"];
    expect(typeof errorId).toBe("string");
    const right = await op.post(r, {
      verb: "reset",
      revision: errorId,
      reset: { areaConfirmedSafe: true },
    });
    await reaches(right.body["commandId"] as string, "completed");
    await until(async () => (await op.state(r))["activity"] === "idle", 5_000);
  });
});

describe("a dispatch naming a mission file that changed (F-06 CUJ 2)", () => {
  it("is rejected with revision mismatch; the right SHA-256 is accepted", async () => {
    const r = robot(0); // idle after the reset above
    const stale = await op.post(r, {
      verb: "dispatch",
      revision: "0".repeat(64),
      dispatch: { missionName: MISSION.name, runId: randomUUID() },
    });
    await reaches(stale.body["commandId"] as string, "rejected");
    expect((await commandRow(c.superuser, stale.body["commandId"] as string))?.reject_reason).toBe(
      "revision_mismatch",
    );
    const ok = await op.post(r, {
      verb: "dispatch",
      revision: MISSION.sha256,
      dispatch: { missionName: MISSION.name, runId: randomUUID() },
    });
    await reaches(ok.body["commandId"] as string, "accepted");
  });
});

describe("a command for an offline robot (CUJ 3)", () => {
  it("is sent when the robot reconnects within its time-to-live", async () => {
    const r = robot(2);
    const sim = sims.get(r.robotId);
    if (!sim) throw new Error("no sim");
    await sim.stop();
    await until(async () => !(await onlineRobots(c.superuser, [r.robotId])).has(r.robotId), 10_000);
    const res = await op.post(r, { verb: "stop_request" });
    expect(res.status).toBe(202);
    const id = res.body["commandId"] as string;
    await sleep(2_000);
    expect((await commandRow(c.superuser, id))?.state).toBe("queued");
    await sim.start();
    await reaches(id, "completed");
  });

  it("expires unsent 5 s after its expiry when the robot stays away", async () => {
    const r = robot(2);
    const sim = sims.get(r.robotId);
    if (!sim) throw new Error("no sim");
    await sim.stop();
    await until(async () => !(await onlineRobots(c.superuser, [r.robotId])).has(r.robotId), 10_000);
    const since = new Date().toISOString();
    const res = await op.post(r, { verb: "stop_request", ttlMs: 1_000 });
    const id = res.body["commandId"] as string;
    const waited = await reaches(id, "expired", 15_000);
    // Expired no earlier than the time-to-live plus the 5 s grace.
    expect(waited).toBeGreaterThanOrEqual(5_000);
    const audit = await commandAudit(c.superuser, fleet.tenantId, id);
    expect(audit.map((a) => [a.stage, a.actor_kind])).toEqual([
      ["requested", "person"],
      ["expired", "system"],
    ]);
    // The expiry's request ID is the command's correlation ID, as for every move (§7).
    expect(audit[1]?.request_id).toBe(res.correlationId);
    // Never sent, even after the robot comes back.
    await sim.start();
    await until(async () => (await onlineRobots(c.superuser, [r.robotId])).has(r.robotId), 10_000);
    await sleep(2_000);
    expect(
      robotLinkLogs(since).some(
        (l) => l["event"] === "robot_link.command.sent" && l["command_id"] === id,
      ),
    ).toBe(false);
  });
});
