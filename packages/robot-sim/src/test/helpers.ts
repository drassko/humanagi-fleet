// Shared test helpers: certificate paths from certs.setup.ts, and a server
// plus robot pair on loopback.
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { Command } from "@humanagi/proto";
import { SimRobot, type SimRobotOptions } from "../robot.js";
import { TestLinkServer, type TestLinkServerOptions } from "../testing/server.js";
import { CERTS_DIR, ROBOT_IDS, TENANT_ID } from "./certs.setup.js";

export { CERTS_DIR, ROBOT_IDS, TENANT_ID };
export const ROBOT_ID = ROBOT_IDS[0] ?? "";
export const CA = `${CERTS_DIR}/root.pem`;
export const SERVER = {
  ca: CA,
  cert: `${CERTS_DIR}/servers/robot-link/cert.pem`,
  key: `${CERTS_DIR}/servers/robot-link/key.pem`,
};
export const robotFiles = (robotId = ROBOT_ID): { ca: string; cert: string; key: string } => ({
  ca: CA,
  cert: `${CERTS_DIR}/robots/${robotId}/cert.pem`,
  key: `${CERTS_DIR}/robots/${robotId}/key.pem`,
});
export const negative = (name: string): { ca: string; cert: string; key: string } => ({
  ca: CA,
  cert: `${CERTS_DIR}/negatives/${name}/cert.pem`,
  key: `${CERTS_DIR}/negatives/${name}/key.pem`,
});

export const MISSION = readFileSync(
  new URL("../../fixtures/synthetic/example-mission.json", import.meta.url),
  "utf8",
);
export const MISSION_SHA = createHash("sha256").update(MISSION).digest("hex");

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Polls until `check` is true, or fails after `timeoutMs`. */
export async function until(
  check: () => boolean,
  timeoutMs = 10_000,
  what = "condition",
): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

export async function startServer(
  opts: Partial<TestLinkServerOptions> = {},
): Promise<{ server: TestLinkServer; port: number }> {
  const server = new TestLinkServer({ ...SERVER, ...opts });
  const port = await server.listen();
  return { server, port };
}

export function newRobot(port: number, opts: Partial<SimRobotOptions> = {}): SimRobot {
  return new SimRobot({
    target: `localhost:${port}`,
    ...robotFiles(opts.robotId),
    robotId: ROBOT_ID,
    tenantId: TENANT_ID,
    inventory: [{ name: "example-mission.json", content: MISSION }],
    positionHz: 0,
    log: () => undefined,
    ...opts,
  });
}

export function command(partial: Partial<Command>): Command {
  return { commandId: randomUUID(), issuedAt: new Date(), ttlMs: 10_000, revision: "", ...partial };
}
