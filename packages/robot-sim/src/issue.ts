// Robot certificates for the simulated robot (F-07): issued with the signer
// core (packages/robot-identity) and the development intermediate, as
// enrollment issues them. Dev and CI only, like robot-sim itself.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { issueRobotCertificate } from "@humanagi/robot-identity";
import { makeTestCsr } from "@humanagi/robot-identity/testing";

/** The robot ID robot-sim uses for the robot at `index` (0, 1, …): …b1, …b2, … */
export function simRobotId(index: number): string {
  return `00000000-0000-4000-8000-${(0xb1 + index).toString(16).padStart(12, "0")}`;
}

/**
 * Writes `<dir>/robots/<id>/cert.pem` (certificate, then the intermediate) and
 * `key.pem` for every robot ID that has none yet, signed by `<dir>/intermediate.pem`.
 */
export async function issueRobotFiles(
  dir: string,
  tenantId: string,
  robotIds: readonly string[],
): Promise<void> {
  const intermediate = join(dir, "intermediate.pem");
  if (!existsSync(intermediate)) {
    throw new Error(`${dir} has no intermediate.pem: run dev-robot-ca.sh --out ${dir} init`);
  }
  const ca = {
    certPem: readFileSync(intermediate, "utf8"),
    keyPem: readFileSync(join(dir, "intermediate.key"), "utf8"),
  };
  for (const robotId of robotIds) {
    const out = join(dir, "robots", robotId);
    if (existsSync(join(out, "cert.pem"))) continue;
    mkdirSync(out, { recursive: true });
    const csr = await makeTestCsr();
    const issued = await issueRobotCertificate({ csrPem: csr.csrPem, tenantId, robotId, ca });
    writeFileSync(join(out, "cert.pem"), `${issued.certificatePem.trim()}\n${ca.certPem.trim()}\n`);
    writeFileSync(join(out, "key.pem"), csr.keyPem);
    chmodSync(join(out, "key.pem"), 0o600);
  }
}
