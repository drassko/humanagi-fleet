// F-08 §12: one correlation ID follows a command from the console's request
// through api's row and robot-link's log lines (sent, answered).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SimRobot } from "@humanagi/robot-sim";
import {
  clients,
  commandRow,
  onlineRobots,
  operator,
  robotLinkLogs,
  seedFleet,
  simRobot,
  until,
  type Clients,
  type Fleet,
  type Operator,
} from "./support.js";

let c: Clients;
let fleet: Fleet;
let op: Operator;
let sim: SimRobot;

beforeAll(async () => {
  c = await clients();
  fleet = await seedFleet(c, 1, "correlation");
  op = await operator(c, fleet);
  const [r] = fleet.robots;
  if (!r) throw new Error("no robot");
  sim = simRobot(r);
  await sim.start();
  await until(async () => (await onlineRobots(c.superuser, [r.robotId])).has(r.robotId), 20_000);
});

afterAll(async () => {
  await sim.stop();
  await c.close();
});

describe("the correlation ID", () => {
  it("is stored with the command and logged by robot-link when it sends and on each answer", async () => {
    const [r] = fleet.robots;
    if (!r) throw new Error("no robot");
    const since = new Date(Date.now() - 1_000).toISOString();
    const res = await op.post(r, { verb: "stop_request" });
    expect(res.status).toBe(202);
    const id = res.body["commandId"] as string;
    await until(async () => (await commandRow(c.superuser, id))?.state === "completed", 10_000);
    expect((await commandRow(c.superuser, id))?.correlation_id).toBe(res.correlationId);
    const mine = robotLinkLogs(since).filter((l) => l["command_id"] === id);
    const events = mine.map((l) => l["event"]);
    expect(events).toContain("robot_link.command.sent");
    expect(events.filter((e) => e === "robot_link.command.answered")).toHaveLength(2);
    for (const l of mine) expect(l["correlation_id"]).toBe(res.correlationId);
    for (const l of mine) expect(l["robot_id"]).toBe(r.robotId);
  });
});
