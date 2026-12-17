import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import { robotIdentity } from "@humanagi/robot-identity";
import { makeKeyPair, makeTestCa, makeTestCsr } from "@humanagi/robot-identity/testing";
import { describe, expect, it } from "vitest";
import { isSigner, loadRobotSigner } from "./signer.js";

const TENANT = "7e000000-0000-4000-8000-000000000001";
const ROBOT = "0b000000-0000-4000-8000-000000000001";

async function dirWith(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "robot-ca-"));
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return dir;
}

describe("loadRobotSigner", () => {
  it("signs with a matching set", async () => {
    const ca = await makeTestCa();
    const dir = await dirWith({
      "intermediate.pem": ca.intermediatePem,
      "intermediate.key": ca.signing.keyPem,
      "root.pem": ca.rootPem,
    });
    const signer = await loadRobotSigner(dir);
    if (!isSigner(signer)) throw new Error(signer.missing);
    const issued = await signer.sign({
      csrPem: (await makeTestCsr()).csrPem,
      tenantId: TENANT,
      robotId: ROBOT,
    });
    expect(robotIdentity(issued.certificatePem)).toEqual({ tenantId: TENANT, robotId: ROBOT });
    expect(signer.notAfter.getTime()).toBe(
      new X509Certificate(ca.intermediatePem).validToDate.getTime(),
    );
  });

  it("reports a missing file", async () => {
    const signer = await loadRobotSigner(await dirWith({}));
    expect(isSigner(signer)).toBe(false);
  });

  it("reports a key that does not match the certificate", async () => {
    const ca = await makeTestCa();
    const other = await makeKeyPair();
    const signer = await loadRobotSigner(
      await dirWith({
        "intermediate.pem": ca.intermediatePem,
        "intermediate.key": other.keyPem,
        "root.pem": ca.rootPem,
      }),
    );
    expect(signer).toEqual({ missing: "the intermediate key does not match its certificate" });
  });
});
