// The F-41 shim against the real robot-link (F-08 §14). Runs only when
// SHIM_PYTHON names the shim's Python and SHIM_REAL_LINK_CERTS names the folder
// robot-link-test wrote for it (cert.pem, key.pem, root.pem, robot.json): CI's
// robot-link-stack job sets both. It proves that today's agent, behind the
// shim, is admitted by robot-link and that robot-link records its presence.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MISSION } from "./test/helpers.js";
import { startShimRobot } from "./testing/shim.js";

const python = process.env.SHIM_PYTHON;
const out = process.env.SHIM_REAL_LINK_CERTS;
const port = Number(process.env.ROBOT_LINK_PORT ?? "9443");
// The harness reads the robot's files from robots/<this ID>/; the identity the
// shim presents comes from the certificate itself.
const HARNESS_ROBOT_DIR = "00000000-0000-4000-8000-0000000000b1";

function presence(robotId: string): string {
  if (!/^[0-9a-f-]{36}$/.test(robotId)) throw new Error("not a robot ID");
  const sql = `SELECT connected FROM app.robot_presence WHERE robot_id = '${robotId}'`;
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
    const { robotId } = JSON.parse(readFileSync(join(out, "robot.json"), "utf8")) as {
      robotId: string;
    };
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
    } finally {
      await robot.stop();
    }
  }, 120_000);
});
