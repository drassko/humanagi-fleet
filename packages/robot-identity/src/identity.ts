// Robot identity from a client certificate's URI SAN (ADR-0027):
// urn:humanagi:tenant:<tenant_id>:robot:<robot_id>, exactly one.
import { X509Certificate } from "node:crypto";

export interface RobotIdentity {
  tenantId: string;
  robotId: string;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ROBOT_URN = new RegExp(`^urn:humanagi:tenant:(${UUID}):robot:(${UUID})$`);

export class IdentityError extends Error {
  override name = "IdentityError";
}

/** Reads the robot identity; throws IdentityError for no URI SAN, two, or a wrong scheme. */
export function robotIdentity(cert: X509Certificate | Buffer | string): RobotIdentity {
  const x509 = cert instanceof X509Certificate ? cert : new X509Certificate(cert);
  const uris = (x509.subjectAltName ?? "")
    .split(/,\s*/)
    .filter((entry) => entry.startsWith("URI:"))
    .map((entry) => entry.slice("URI:".length));
  if (uris.length === 0) throw new IdentityError("the certificate has no URI SAN");
  if (uris.length > 1)
    throw new IdentityError(`the certificate has ${uris.length} URI SANs; exactly one is allowed`);
  const match = ROBOT_URN.exec(uris[0] ?? "");
  if (!match) throw new IdentityError("the URI SAN is not urn:humanagi:tenant:<uuid>:robot:<uuid>");
  return { tenantId: match[1] ?? "", robotId: match[2] ?? "" };
}

/** The URI SAN that names a robot (ADR-0027): `urn:humanagi:tenant:<tenant>:robot:<robot>`. */
export function robotUri(tenantId: string, robotId: string): string {
  const uri = `urn:humanagi:tenant:${tenantId}:robot:${robotId}`;
  if (!ROBOT_URN.test(uri)) throw new IdentityError("tenant and robot IDs must be lowercase UUIDs");
  return uri;
}
