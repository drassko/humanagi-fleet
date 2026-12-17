/**
 * The robot certificate signer (F-07, Technical Plan §6). The only code that
 * reads the intermediate robot CA key. The key is mounted read-only into `api`
 * alone; any code running in `api` could reach it, which ADR-0027's amendment
 * records with its "Revisit when" (a separate signer).
 *
 * A missing or mismatched set does not stop `api`: enrollment and token issue
 * answer 503 `enrollment-unavailable` instead.
 */
import { createPublicKey, createPrivateKey, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { issueRobotCertificate, type IssuedCertificate } from "@humanagi/robot-identity";

export interface RobotCertificateSigner {
  sign(input: { csrPem: string; tenantId: string; robotId: string }): Promise<IssuedCertificate>;
  /** The intermediate, PEM: returned with every certificate. */
  chainPem: string;
  /** The robot CA root, PEM: what enrollment tokens pin. */
  rootPem: string;
  notAfter: Date;
}

export type SignerOrMissing = RobotCertificateSigner | { missing: string };

export function isSigner(s: SignerOrMissing | undefined): s is RobotCertificateSigner {
  return s !== undefined && !("missing" in s);
}

/** A signer over PEM material already in memory (tests, and `loadRobotSigner`). */
export function robotSigner(material: {
  intermediatePem: string;
  intermediateKeyPem: string;
  rootPem: string;
}): SignerOrMissing {
  let intermediate: X509Certificate;
  try {
    intermediate = new X509Certificate(material.intermediatePem);
    new X509Certificate(material.rootPem);
  } catch {
    return { missing: "the robot CA certificates cannot be read" };
  }
  try {
    const fromKey = createPublicKey(createPrivateKey(material.intermediateKeyPem))
      .export({ type: "spki", format: "der" })
      .toString("base64");
    const fromCert = intermediate.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64");
    if (fromKey !== fromCert)
      return { missing: "the intermediate key does not match its certificate" };
  } catch {
    return { missing: "the intermediate key cannot be read" };
  }
  const ca = { certPem: material.intermediatePem, keyPem: material.intermediateKeyPem };
  return {
    sign: ({ csrPem, tenantId, robotId }) =>
      issueRobotCertificate({ csrPem, tenantId, robotId, ca }),
    chainPem: material.intermediatePem,
    rootPem: material.rootPem,
    notAfter: intermediate.validToDate,
  };
}

/** Reads `intermediate.pem`, `intermediate.key` and `root.pem` from `dir`. */
export async function loadRobotSigner(dir: string): Promise<SignerOrMissing> {
  let files: [string, string, string];
  try {
    files = await Promise.all([
      readFile(join(dir, "intermediate.pem"), "utf8"),
      readFile(join(dir, "intermediate.key"), "utf8"),
      readFile(join(dir, "root.pem"), "utf8"),
    ]);
  } catch {
    return { missing: `the robot CA files are not in ${dir}` };
  }
  return robotSigner({
    intermediatePem: files[0],
    intermediateKeyPem: files[1],
    rootPem: files[2],
  });
}
