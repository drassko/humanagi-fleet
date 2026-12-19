// The development robot certificates ingest's unit tests use, into
// services/ingest/.certs (git-ignored). Dev and CI only (F-12 P4), as robot-link's.
// - deploy/compose/scripts/dev-robot-ca.sh: the root and intermediate, the
//   server certificate (names robot-link, ingest and localhost) and the negative cases;
// - the signer core (packages/robot-identity): two robots' certificates as
//   enrollment issues them, and a superseded one for the first robot.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { issueRobotCertificate } from "@humanagi/robot-identity";
import { makeTestCsr } from "@humanagi/robot-identity/testing";

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
export const CERTS_DIR = fileURLToPath(new URL("../../.certs", import.meta.url));
const SCRIPT = `${ROOT}deploy/compose/scripts/dev-robot-ca.sh`;
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;

export const TENANT_ID = "00000000-0000-4000-8000-0000000000a1";
export const ROBOT_IDS = [
  "00000000-0000-4000-8000-0000000000b1",
  "00000000-0000-4000-8000-0000000000b2",
] as const;

function fresh(): boolean {
  const root = join(CERTS_DIR, "root.pem");
  return (
    existsSync(root) &&
    Date.now() - statSync(root).mtimeMs < MAX_AGE_MS &&
    existsSync(join(CERTS_DIR, "robots", "superseded", "cert.pem"))
  );
}

async function issue(robotId: string, name: string): Promise<void> {
  const out = join(CERTS_DIR, "robots", name);
  if (existsSync(join(out, "cert.pem"))) return;
  const ca = {
    certPem: readFileSync(join(CERTS_DIR, "intermediate.pem"), "utf8"),
    keyPem: readFileSync(join(CERTS_DIR, "intermediate.key"), "utf8"),
  };
  mkdirSync(out, { recursive: true });
  const csr = await makeTestCsr();
  const issued = await issueRobotCertificate({
    csrPem: csr.csrPem,
    tenantId: TENANT_ID,
    robotId,
    ca,
  });
  writeFileSync(join(out, "cert.pem"), `${issued.certificatePem.trim()}\n${ca.certPem.trim()}\n`);
  writeFileSync(join(out, "key.pem"), csr.keyPem);
  chmodSync(join(out, "key.pem"), 0o600);
}

export default async function setup(): Promise<void> {
  if (fresh()) return;
  rmSync(CERTS_DIR, { recursive: true, force: true });
  const run = (...args: string[]): void => {
    execFileSync("bash", [SCRIPT, "--out", CERTS_DIR, ...args], { stdio: "pipe" });
  };
  run("init");
  run("server");
  run("negatives");
  for (const id of ROBOT_IDS) await issue(id, id);
  await issue(ROBOT_IDS[0], "superseded");
}
