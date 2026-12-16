// Issues the development robot certificates the tests use (F-06), with
// deploy/compose/scripts/dev-robot-ca.sh, into packages/robot-sim/.certs
// (git-ignored). Dev and CI only.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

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
  const ca = `${CERTS_DIR}/ca.pem`;
  return (
    existsSync(ca) &&
    Date.now() - statSync(ca).mtimeMs < MAX_AGE_MS &&
    existsSync(`${CERTS_DIR}/negatives`)
  );
}

export default function setup(): void {
  if (fresh()) return;
  rmSync(CERTS_DIR, { recursive: true, force: true });
  const run = (...args: string[]): void => {
    execFileSync("bash", [SCRIPT, "--out", CERTS_DIR, ...args], { stdio: "pipe" });
  };
  run("init");
  for (const robot of ROBOT_IDS) run("robot", TENANT_ID, robot);
  run("server");
  run("negatives");
}
