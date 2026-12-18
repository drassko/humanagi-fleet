// Offline modes over a real link (F-06, item 26): a clean close, a 30 s
// black hole through the proxy, and a restart; and offlineFor (F-43), the
// dev fleet's offline periods.
import { afterEach, describe, expect, it } from "vitest";
import { AckState, EventType } from "@humanagi/proto";
import type { SimRobot } from "./robot.js";
import type { TestLinkServer } from "./testing/server.js";
import {
  MISSION_SHA,
  command,
  newRobot,
  sleep,
  startServer,
  until,
  ROBOT_ID,
} from "./test/helpers.js";

let server: TestLinkServer | undefined;
let robot: SimRobot | undefined;
afterEach(async () => {
  await robot?.stop();
  await server?.close();
  robot = undefined;
  server = undefined;
});

const hellos = (s: TestLinkServer): number => s.transcript.filter((e) => e.envelope?.hello).length;

describe("offline modes", () => {
  it("close: the server sees the stream end within 1 s", async () => {
    const s = await startServer();
    server = s.server;
    robot = newRobot(s.port);
    await robot.start();
    await until(() => hellos(s.server) === 1);
    const at = Date.now();
    await robot.close();
    await until(
      () => s.server.transcript.some((e) => e.kind === "stream_end"),
      1_000,
      "stream end",
    );
    expect(Date.now() - at).toBeLessThan(1_000);
  });

  it("blackhole(30 s): the server's link ends within 20 s", async () => {
    const s = await startServer({ keepaliveTimeMs: 10_000, keepaliveTimeoutMs: 5_000 });
    server = s.server;
    robot = newRobot(s.port, { viaProxy: true });
    await robot.start();
    await until(() => hellos(s.server) === 1);
    const at = Date.now();
    await robot.blackhole(30_000);
    await until(
      () => s.server.transcript.some((e) => e.kind === "stream_end"),
      20_000,
      "stream end",
    );
    expect(Date.now() - at).toBeLessThan(20_000);
  });

  it("restart: Hello at seq 1, remembered IDs answered from memory, events replayed from the previous boot", async () => {
    const s = await startServer();
    server = s.server;
    robot = newRobot(s.port, { waypointMs: 2_000 });
    await robot.start();
    await until(() => hellos(s.server) === 1);
    const dispatch = command({
      ttlMs: 30_000,
      revision: MISSION_SHA,
      dispatch: { runId: "run-r", robotMissionName: "example-mission.json" },
    });
    s.server.sendCommand(ROBOT_ID, dispatch);
    await until(() => s.server.transcript.some((e) => e.envelope?.event));
    await robot.restart();
    await until(() => hellos(s.server) === 2);
    const second = s.server.transcript.filter((e) => e.stream === 2);
    expect(second[0]?.envelope?.hello).toBeDefined();
    expect(second[0]?.envelope?.seq).toBe(1n);
    await until(() =>
      s.server.transcript.some((e) => e.stream === 2 && e.envelope?.event?.fromPreviousBoot),
    );
    const replayed = s.server.transcript.find((e) => e.stream === 2 && e.envelope?.event)?.envelope
      ?.event;
    expect(replayed).toMatchObject({ runId: "run-r", fromPreviousBoot: true, ageMs: 0 });

    s.server.sendCommand(ROBOT_ID, dispatch);
    await until(
      () =>
        s.server.transcript.filter((e) => e.envelope?.ack?.commandId === dispatch.commandId)
          .length >= 2,
    );
    const answers = s.server.transcript.filter(
      (e) => e.envelope?.ack?.commandId === dispatch.commandId,
    );
    expect(answers.map((e) => e.envelope?.ack?.state)).toEqual([
      AckState.ACK_STATE_ACCEPTED,
      AckState.ACK_STATE_ACCEPTED,
    ]);
    expect(robot.state.runId).toBe("run-r");
  });

  it("offlineFor(3 s): the stream ends at once, no reconnect before 3 s, the run keeps going and its events arrive after the snapshot", async () => {
    const s = await startServer();
    server = s.server;
    // One waypoint a second: the run spans the hold.
    robot = newRobot(s.port, { waypointMs: 1_000, captureMs: 1_000 });
    await robot.start();
    await until(() => hellos(s.server) === 1);
    robot.startManualRun("example-mission.json");
    const runId = robot.state.runId;
    await until(() =>
      s.server.transcript.some(
        (e) => e.envelope?.event?.type === EventType.EVENT_TYPE_WAYPOINT_REACHED,
      ),
    );
    const at = Date.now();
    robot.offlineFor(3_000);
    expect(robot.report.online).toBe(false);
    await until(
      () => s.server.transcript.some((e) => e.kind === "stream_end"),
      1_000,
      "stream end",
    );
    const reachedBefore = robot.state.reached;
    await sleep(2_500);
    expect(hellos(s.server)).toBe(1);
    // The run kept stepping during the hold.
    expect(robot.state.reached).toBeGreaterThan(reachedBefore);
    await until(() => hellos(s.server) === 2, 5_000, "the second Hello");
    expect(Date.now() - at).toBeGreaterThanOrEqual(3_000);
    // Events produced while offline arrive on the new stream, after its snapshot.
    await until(() => s.server.transcript.some((e) => e.stream === 2 && e.envelope?.event));
    const second = s.server.transcript.filter((e) => e.stream === 2 && e.envelope);
    const firstState = second.findIndex((e) => e.envelope?.state);
    const firstEvent = second.findIndex((e) => e.envelope?.event);
    expect(firstState).toBeGreaterThanOrEqual(0);
    expect(firstEvent).toBeGreaterThan(firstState);
    const replayed = second.filter((e) => e.envelope?.event).map((e) => e.envelope?.event);
    expect(replayed.every((e) => e?.runId === runId)).toBe(true);
    expect(
      replayed.some(
        (e) =>
          e !== undefined &&
          (e.type === EventType.EVENT_TYPE_WAYPOINT_REACHED ||
            e.type === EventType.EVENT_TYPE_CAPTURE_DONE) &&
          e.ageMs > 0,
      ),
    ).toBe(true);
  });

  it("offlineFor during a hold extends it", async () => {
    const s = await startServer();
    server = s.server;
    robot = newRobot(s.port);
    await robot.start();
    await until(() => hellos(s.server) === 1);
    const at = Date.now();
    robot.offlineFor(1_000);
    await sleep(500);
    robot.offlineFor(2_500);
    await until(() => hellos(s.server) === 2, 6_000, "the second Hello");
    expect(Date.now() - at).toBeGreaterThanOrEqual(3_000);
  });

  it("offlineFor during backoff: a reconnect timer already pending does not connect early", async () => {
    const s = await startServer();
    server = s.server;
    robot = newRobot(s.port, { reconnectMinMs: 300 });
    await robot.start();
    await until(() => hellos(s.server) === 1);
    // close() schedules a reconnect after 300 ms; the hold must win.
    await robot.close();
    const at = Date.now();
    robot.offlineFor(2_000);
    await sleep(1_500);
    expect(hellos(s.server)).toBe(1);
    await until(() => hellos(s.server) === 2, 5_000, "the second Hello");
    expect(Date.now() - at).toBeGreaterThanOrEqual(2_000);
  });

  it("stop() during a re-armed hold leaves no reconnect timer", async () => {
    const s = await startServer();
    server = s.server;
    robot = newRobot(s.port);
    await robot.start();
    await until(() => hellos(s.server) === 1);
    robot.offlineFor(500);
    await sleep(200);
    robot.offlineFor(3_000);
    // The first timer fires at 500 ms and re-arms itself for the rest of the hold.
    await sleep(700);
    const timer = (r: unknown) => (r as { reconnectTimer: unknown }).reconnectTimer;
    expect(timer(robot)).toBeDefined();
    await robot.stop();
    expect(timer(robot)).toBeUndefined();
    await sleep(2_500);
    expect(hellos(s.server)).toBe(1);
  });
});
