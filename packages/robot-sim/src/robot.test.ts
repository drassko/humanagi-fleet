// SimRobot's StateSnapshot (F-08 target 34): it reports a Wi-Fi link at 80 %.
import { afterEach, describe, expect, it } from "vitest";
import { LinkType } from "@humanagi/proto";
import type { SimRobot } from "./robot.js";
import type { TestLinkServer } from "./testing/server.js";
import { newRobot, startServer, until } from "./test/helpers.js";

let server: TestLinkServer | undefined;
let robot: SimRobot | undefined;
afterEach(async () => {
  await robot?.stop();
  await server?.close();
  robot = undefined;
  server = undefined;
});

describe("SimRobot's StateSnapshot", () => {
  it("reports its link as Wi-Fi with an 80 % signal", async () => {
    const s = await startServer();
    server = s.server;
    robot = newRobot(s.port);
    await robot.start();
    await until(() => s.server.transcript.some((e) => e.envelope?.state));
    const state = s.server.transcript.find((e) => e.envelope?.state)?.envelope?.state;
    expect(state?.link).toEqual({ type: LinkType.LINK_TYPE_WIFI, signalPercent: 80 });
  });
});
