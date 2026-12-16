// Offline modes over a real link (F-06, item 26): a clean close, a 30 s
// black hole through the proxy, and a restart.
import { afterEach, describe, expect, it } from "vitest";
import { AckState } from "@humanagi/proto";
import type { SimRobot } from "./robot.js";
import type { TestLinkServer } from "./testing/server.js";
import { MISSION_SHA, command, newRobot, startServer, until, ROBOT_ID } from "./test/helpers.js";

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
});
