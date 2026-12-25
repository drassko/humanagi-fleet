// F-46 (design docs/designs/F-46-robot-event-recording.md): robot-link stores the
// events robots send in app.robot_events. A synthetic robot (CLAUDE.md §5.2)
// against the real robot-link: events stored once at the time they happened,
// re-offered copies not stored again, events kept through a link outage dated
// in place, and an event from before a reboot dated by its arrival.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ErrorReason } from "@humanagi/proto";
import type { SimRobot } from "@humanagi/robot-sim";
import {
  clients,
  eventRows,
  onlineRobots,
  seedFleet,
  sentEventIds,
  simRobot,
  until,
  type Clients,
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

describe("a robot's events (F-46)", () => {
  it("stores events once, in place, and marks previous-boot events", async () => {
    const fleet = await seedFleet(c, 1, "events");
    const [robot] = fleet.robots;
    if (!robot) throw new Error("no robot");
    const sim = simRobot(robot);
    sims.push(sim);
    const rows = () => eventRows(c.superuser, robot.robotId);
    const online = async () => (await onlineRobots(c.superuser, [robot.robotId])).size === 1;
    await sim.start();
    await until(online, 20_000);

    // 1. Stored once (CUJ 1, with error events standing in for a waypoint).
    sim.latchError(ErrorReason.ERROR_REASON_STOP_REQUEST, "test fault");
    sim.clearError();
    await until(async () => (await rows()).length >= 2, 20_000);
    const first = await rows();
    expect(first.map((r) => [r.type, r.gapBefore])).toEqual([
      ["error_raised", true],
      ["error_cleared", false],
    ]);
    for (const r of first) {
      expect(r.receivedAt.getTime() - r.time.getTime()).toBeLessThan(1_000);
    }
    const firstIds = first.map((r) => r.eventId);

    // 2. A re-offered copy (CUJ 3): both events were sent less than 30 s before
    // the drop (the simulator's replay window), so it sends them again.
    let since = sim.transcript.length;
    sim.offlineFor(5_000);
    await until(() => {
      const again = sentEventIds(sim, since);
      return firstIds.every((id) => again.includes(id));
    }, 20_000);

    // 3. Late, in place (CUJ 2): an error latched while offline is sent after
    // the reconnect with its age, and dated when it happened.
    sim.offlineFor(10_000);
    sim.latchError(ErrorReason.ERROR_REASON_STOP_REQUEST, "offline fault");
    const late = async () =>
      (await rows()).find((r) => r.type === "error_raised" && !firstIds.includes(r.eventId));
    await until(async () => (await late()) !== undefined, 30_000);
    const lateRow = await late();
    if (!lateRow) throw new Error("no late row");
    expect(lateRow.receivedAt.getTime() - lateRow.time.getTime()).toBeGreaterThanOrEqual(5_000);
    // The copies of step 2 arrived before this event, and one robot's events are
    // written in order, so they were handled: still one row each.
    for (const id of firstIds) {
      expect((await rows()).filter((r) => r.eventId === id)).toHaveLength(1);
    }

    // 4. Previous boot (CUJ 6): an error cleared while offline, then a reboot
    // during the hold; the clear arrives marked previous-boot, dated on arrival.
    since = sim.transcript.length;
    sim.offlineFor(10_000);
    sim.clearError();
    await sim.restart();
    await until(() => sentEventIds(sim, since).includes(lateRow.eventId), 30_000);
    const clearId = sentEventIds(sim, since).find(
      (id) => id !== lateRow.eventId && !firstIds.includes(id),
    );
    if (!clearId) throw new Error("no previous-boot clear sent");
    await until(async () => (await rows()).some((r) => r.eventId === clearId), 20_000);
    const cleared = (await rows()).find((r) => r.eventId === clearId);
    expect(cleared).toMatchObject({ type: "error_cleared", fromPreviousBoot: true });
    expect(cleared?.time.getTime()).toBe(cleared?.receivedAt.getTime());
    // Step 3's error_raised, re-offered as a previous-boot copy, added no row.
    expect((await rows()).filter((r) => r.eventId === lateRow.eventId)).toHaveLength(1);
  }, 120_000);
});
