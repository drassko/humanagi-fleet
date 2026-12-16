// TestLinkServer behaviour the robot side relies on (F-06, item 26).
import { afterEach, describe, expect, it } from "vitest";
import { Activity, Envelope, RobotLinkClient } from "@humanagi/proto";
import { robotCredentials } from "./tls.js";
import type { SimRobot } from "./robot.js";
import type { TestLinkServer } from "./testing/server.js";
import {
  MISSION_SHA,
  ROBOT_ID,
  command,
  newRobot,
  robotFiles,
  startServer,
  until,
} from "./test/helpers.js";

let server: TestLinkServer | undefined;
let robot: SimRobot | undefined;
afterEach(async () => {
  await robot?.stop();
  await server?.close();
  robot = undefined;
  server = undefined;
});

describe("TestLinkServer", () => {
  it("reads the peer certificate through getAuthContext()", async () => {
    const s = await startServer();
    server = s.server;
    robot = newRobot(s.port);
    await robot.start();
    await until(() => s.server.transcript.some((e) => e.envelope?.hello));
    expect(s.server.peerCertificateSource).toBe("getAuthContext");
  });

  it("R10: a second stream from the same certificate replaces the first", async () => {
    const s = await startServer();
    server = s.server;
    robot = newRobot(s.port);
    await robot.start();
    await until(() => s.server.transcript.some((e) => e.envelope?.hello));
    await robot.openSecondStream();
    await until(() => s.server.transcript.some((e) => e.kind === "stream_end" && e.stream === 1));
    await until(() => s.server.transcript.some((e) => e.envelope?.hello && e.stream === 2));
    expect(s.server.isConnected(ROBOT_ID)).toBe(true);
  });

  it("closes a stream that sends no Hello within the timeout", async () => {
    const s = await startServer({ helloTimeoutMs: 500 });
    server = s.server;
    const client = new RobotLinkClient(`localhost:${s.port}`, robotCredentials(robotFiles()));
    const call = client.connect();
    const ended = new Promise<void>((resolve) => {
      call.on("error", () => resolve());
      call.on("end", () => resolve());
    });
    await ended;
    expect(s.server.transcript.map((e) => e.kind)).toEqual(["stream_end"]);
    client.close();
  });

  it("queues commands until it has answered the first clock probe", async () => {
    const s = await startServer();
    server = s.server;
    s.server.delayClockSamples(1_000);
    s.server.sendCommand(
      ROBOT_ID,
      command({
        ttlMs: 30_000,
        revision: MISSION_SHA,
        dispatch: { runId: "r1", robotMissionName: "example-mission.json" },
      }),
    );
    robot = newRobot(s.port);
    await robot.start();
    await until(() => s.server.transcript.some((e) => e.envelope?.ack), 10_000, "an ack");
    const firstProbe = robot.transcript.find((e) => e.clockProbe);
    const ack = s.server.transcript.find((e) => e.envelope?.ack);
    // The command was held for the delayed clock answer, so the robot had an estimate.
    expect(firstProbe).toBeDefined();
    expect(ack?.envelope?.ack?.rejectReason).toBe(0);
  });

  it("keeps an unknown Activity value as unknown", async () => {
    const s = await startServer();
    server = s.server;
    robot = newRobot(s.port, { setup: { activity: 99 as Activity } });
    await robot.start();
    await until(() => s.server.transcript.some((e) => e.envelope?.state));
    const state = s.server.transcript.find((e) => e.envelope?.state)?.envelope?.state;
    expect(state?.activity).toBe(99);
    expect(
      Envelope.toJSON(Envelope.fromPartial({ state: { activity: 99 as Activity } })),
    ).toMatchObject({ state: { activity: "UNRECOGNIZED" } });
  });
});
