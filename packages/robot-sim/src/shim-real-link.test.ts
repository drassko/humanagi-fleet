// The F-41 shim against the real robot-link (F-08 §14). Runs only when
// SHIM_PYTHON names the shim's Python and SHIM_REAL_LINK_CERTS names the folder
// robot-link-test wrote for it (cert.pem, key.pem, root.pem, robot.json): CI's
// robot-link-stack job sets both. It proves that today's agent, behind the
// shim, is admitted by robot-link and that robot-link records its presence.
// F-10: it then sends end mission, a stop request and a reset through Nginx
// (https://localhost:HTTPS_PORT, trusted through NODE_EXTRA_CA_CERTS) with the
// operator session the fixture wrote, as the console does.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MISSION } from "./test/helpers.js";
import { startShimRobot } from "./testing/shim.js";

const python = process.env.SHIM_PYTHON;
const out = process.env.SHIM_REAL_LINK_CERTS;
const port = Number(process.env.ROBOT_LINK_PORT ?? "9443");
const https = `https://localhost:${process.env.HTTPS_PORT ?? "8443"}`;
// The harness reads the robot's files from robots/<this ID>/; the identity the
// shim presents comes from the certificate itself.
const HARNESS_ROBOT_DIR = "00000000-0000-4000-8000-0000000000b1";

function presence(robotId: string, column = "connected"): string {
  if (!/^[0-9a-f-]{36}$/.test(robotId)) throw new Error("not a robot ID");
  if (!/^[a-z_:]+$/.test(column)) throw new Error("not a column");
  const sql = `SELECT ${column} FROM app.robot_presence WHERE robot_id = '${robotId}'`;
  return execFileSync("docker", [
    "compose",
    "--project-directory",
    "../../deploy/compose",
    "-f",
    "../../deploy/compose/docker-compose.yml",
    "exec",
    "-T",
    "-e",
    `Q=${sql}`,
    "postgres",
    "sh",
    "-c",
    'psql -U postgres -d "$POSTGRES_DB" -tA -c "$Q"',
  ])
    .toString()
    .trim();
}

// The reason for a skip, shown in the run's output (vitest hides console output
// from a file whose tests all skip), so a CI change that drops the variables is
// noticed (F-08 §14).
it.runIf(!python || !out)(
  "is not run here: set SHIM_PYTHON and SHIM_REAL_LINK_CERTS (CI's robot-link-stack job does)",
  () => {
    console.warn("shim-real-link: skipped, SHIM_PYTHON or SHIM_REAL_LINK_CERTS is unset");
  },
);

describe.skipIf(!python || !out)("the shim against the real robot-link", () => {
  it("is admitted, and its presence is recorded", async () => {
    if (!python || !out) return;
    const fixture = JSON.parse(readFileSync(join(out, "robot.json"), "utf8")) as {
      robotId: string;
      siteId: string;
      cookie: string;
      context: string;
    };
    const { robotId } = fixture;
    const certs = mkdtempSync(join(tmpdir(), "shim-real-link-"));
    mkdirSync(join(certs, "robots", HARNESS_ROBOT_DIR), { recursive: true });
    copyFileSync(join(out, "cert.pem"), join(certs, "robots", HARNESS_ROBOT_DIR, "cert.pem"));
    copyFileSync(join(out, "key.pem"), join(certs, "robots", HARNESS_ROBOT_DIR, "key.pem"));
    copyFileSync(join(out, "root.pem"), join(certs, "root.pem"));

    const robot = await startShimRobot(
      port,
      { inventory: [{ name: "example-mission.json", content: MISSION }] },
      { python, certs },
    );
    try {
      const deadline = Date.now() + 45_000;
      let connected = "";
      while (connected !== "t" && Date.now() < deadline) {
        connected = presence(robotId);
        if (connected !== "t") await new Promise((r) => setTimeout(r, 500));
      }
      expect(connected).toBe("t");

      // F-10 (Technical Plan §13): the shim declares its four verbs in Hello.
      const verbs = JSON.parse(presence(robotId, "supported_commands")) as { verb: string }[];
      expect(verbs.map((v) => v.verb)).toEqual([
        "dispatch",
        "end_mission",
        "reset",
        "stop_request",
      ]);

      const ops = consoleClient(fixture);
      // End mission with no run: the robot refuses it.
      const ended = await ops.send({
        verb: "end_mission",
        revision: "3f000000-0000-4000-8000-0000000000e1",
      });
      expect(await ops.finalState(ended)).toBe("rejected");
      // A stop request: accepted, then completed, with the error latched as a stop request.
      const stopped = await ops.send({
        verb: "stop_request",
        ttlMs: 30_000,
        stopRequest: { reason: "F-10 shim test" },
      });
      expect(await ops.finalState(stopped)).toBe("completed");
      const latched = await ops.waitForState((s) => s.errorReason === "stop_request");
      const errorId = latched.errorId;
      expect(typeof errorId).toBe("string");
      // A reset naming that error: completed.
      const reset = await ops.send({
        verb: "reset",
        revision: errorId,
        reset: { areaConfirmedSafe: true },
      });
      expect(await ops.finalState(reset)).toBe("completed");
      await ops.waitForState((s) => s.errorId === null);
    } finally {
      await robot.stop();
    }
  }, 180_000);
});

/** The console's calls through Nginx with the fixture's operator session. */
function consoleClient(f: { siteId: string; robotId: string; cookie: string; context: string }) {
  const base = `${https}/v1/sites/${f.siteId}/robots/${f.robotId}`;
  const headers = {
    cookie: f.cookie,
    "x-hf-context": f.context,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    async send(body: Record<string, unknown>): Promise<string> {
      const commandId = randomUUID();
      const res = await fetch(`${base}/commands`, {
        method: "POST",
        headers,
        body: JSON.stringify({ commandId, ...body }),
      });
      expect(res.status, await res.clone().text()).toBe(202);
      return commandId;
    },
    /** Polls the command until it leaves queued and accepted; returns its state. */
    async finalState(commandId: string): Promise<string> {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const res = await fetch(`${base}/commands/${commandId}`, { headers });
        const { state } = (await res.json()) as { state: string };
        if ((state !== "queued" && state !== "accepted") || Date.now() > deadline) return state;
        await sleep(250);
      }
    },
    /** Polls the state read until `check` holds. */
    async waitForState(
      check: (s: Record<string, unknown>) => boolean,
    ): Promise<Record<string, unknown>> {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const res = await fetch(`${base}/state`, { headers });
        const state = (await res.json()) as Record<string, unknown>;
        if (check(state)) return state;
        if (Date.now() > deadline) throw new Error(`state never matched: ${JSON.stringify(state)}`);
        await sleep(250);
      }
    },
  };
}
