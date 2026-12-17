// The development robot certificates the tests use (F-06, F-07), into
// packages/robot-sim/.certs (git-ignored). Dev and CI only.
// - deploy/compose/scripts/dev-robot-ca.sh: the root and intermediate, the
//   robot-link server certificate and the negative cases;
// - the signer core (packages/robot-identity): the robots' certificates, as
//   enrollment issues them.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { issueRobotFiles } from "../issue.js";

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
export const CERTS_DIR = fileURLToPath(new URL("../../.certs", import.meta.url));
const SCRIPT = `${ROOT}deploy/compose/scripts/dev-robot-ca.sh`;
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;

export const TENANT_ID = "00000000-0000-4000-8000-0000000000a1";
export const ROBOT_IDS = [
  "00000000-0000-4000-8000-0000000000b1",
  "00000000-0000-4000-8000-0000000000b2",
];

function fresh(): boolean {
  const root = `${CERTS_DIR}/root.pem`;
  return (
    existsSync(root) &&
    Date.now() - statSync(root).mtimeMs < MAX_AGE_MS &&
    existsSync(`${CERTS_DIR}/negatives`)
  );
}

export default async function setup(): Promise<void> {
  if (!fresh()) {
    rmSync(CERTS_DIR, { recursive: true, force: true });
    const run = (...args: string[]): void => {
      execFileSync("bash", [SCRIPT, "--out", CERTS_DIR, ...args], { stdio: "pipe" });
    };
    run("init");
    run("server");
    run("negatives");
  }
  await issueRobotFiles(CERTS_DIR, TENANT_ID, ROBOT_IDS);
}
