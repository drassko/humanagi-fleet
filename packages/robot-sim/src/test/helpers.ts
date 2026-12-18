// Shared test helpers: certificate paths from certs.setup.ts, and a server
// plus robot pair on loopback.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Command } from "@humanagi/proto";
import { readScene } from "../fleet.js";
import { issueRobotFiles } from "../issue.js";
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

/**
 * A folder shaped like `pnpm dev:fleet`'s output (F-10): root.pem, robots.json
 * and robots/<id>/{cert,key}.pem for every robot of the dev fleet scene, issued
 * with the test intermediate into a temporary folder. Synthetic robot IDs.
 */
export async function devFleetCerts(): Promise<{ dir: string; ids: Map<string, string> }> {
  const dir = mkdtempSync(join(tmpdir(), "dev-fleet-"));
  for (const f of ["root.pem", "intermediate.pem", "intermediate.key"]) {
    cpSync(join(CERTS_DIR, f), join(dir, f));
  }
  const scene = readScene(DEV_FLEET_SCENE);
  const ids = new Map(
    scene.robots.map((r, i) => [
      r.name,
      `00000000-0000-4000-8000-${(0xf01 + i).toString(16).padStart(12, "0")}`,
    ]),
  );
  await issueRobotFiles(dir, TENANT_ID, [...ids.values()]);
  writeFileSync(
    join(dir, "robots.json"),
    JSON.stringify(
      [...ids].map(([name, robotId]) => ({
        name,
        robotId,
        siteId: "5e000000-0000-4000-8000-000000000001",
      })),
    ),
  );
  return { dir, ids };
}

export const DEV_FLEET_SCENE = new URL(
  "../../fixtures/synthetic/dev-fleet/dev-fleet.json",
  import.meta.url,
).pathname;
