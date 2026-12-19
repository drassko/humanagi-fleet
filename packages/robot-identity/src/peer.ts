/**
 * The identity of a connecting robot (F-08 §5, rule 13; moved here by F-12). TLS has already
 * checked the chain to the robot CA and the validity dates; this reads the
 * one robot URI SAN and checks the certificate is a client certificate only.
 * Whether it is the robot's current certificate is the cache's question.
 */
import { createHash, X509Certificate } from "node:crypto";
import { robotIdentity } from "./identity.js";

const CLIENT_AUTH = "1.3.6.1.5.5.7.3.2";
const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";

export interface PeerIdentity {
  tenantId: string;
  robotId: string;
  /** SHA-256 of the certificate's DER bytes, lowercase hex. */
  fingerprint: string;
  notAfter: Date;
}

export class BadIdentity extends Error {
  override name = "BadIdentity";
}

export function peerIdentity(raw: Buffer | undefined): PeerIdentity {
  if (!raw || raw.length === 0) throw new BadIdentity("no client certificate");
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(raw);
  } catch {
    throw new BadIdentity("the client certificate cannot be parsed");
  }
  const usages = cert.keyUsage ?? [];
  if (!usages.includes(CLIENT_AUTH)) throw new BadIdentity("the certificate lacks clientAuth");
  if (usages.includes(SERVER_AUTH)) throw new BadIdentity("the certificate also has serverAuth");
  let id: { tenantId: string; robotId: string };
  try {
    id = robotIdentity(cert);
  } catch (err) {
    throw new BadIdentity((err as Error).message);
  }
  return {
    tenantId: id.tenantId,
    robotId: id.robotId,
    fingerprint: createHash("sha256").update(cert.raw).digest("hex"),
    notAfter: new Date(cert.validTo),
  };
}
