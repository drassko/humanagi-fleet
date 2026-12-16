// TLS 1.3 with mutual authentication for the robot link (CLAUDE.md §2 rule 13).
import { ChannelCredentials, ServerCredentials, credentials } from "@grpc/grpc-js";
import { createSecureContext, type PeerCertificate, type SecureContextOptions } from "node:tls";
import { readFileSync } from "node:fs";

/** PEM files of one party: its CA chain, certificate and key. */
export interface TlsFiles {
  ca: string;
  cert: string;
  key: string;
}

const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";

function read(files: TlsFiles): SecureContextOptions {
  return {
    ca: readFileSync(files.ca),
    cert: readFileSync(files.cert),
    key: readFileSync(files.key),
  };
}

/**
 * Client credentials for a robot: TLS 1.3 minimum, its client certificate, and
 * a check that the server's certificate carries serverAuth. gRPC checks the
 * hostname before calling checkServerIdentity.
 */
export function robotCredentials(
  files: TlsFiles,
  tlsOptions: SecureContextOptions = {},
): ChannelCredentials {
  const context = createSecureContext({ minVersion: "TLSv1.3", ...read(files), ...tlsOptions });
  return credentials.createFromSecureContext(context, {
    checkServerIdentity: (_host: string, cert: PeerCertificate) =>
      cert.ext_key_usage?.includes(SERVER_AUTH)
        ? undefined
        : new Error("the server certificate lacks serverAuth"),
  });
}

/**
 * Server credentials with their own TLS 1.3 minimum (not the process-wide
 * tls.DEFAULT_MIN_VERSION) and a required, verified client certificate.
 */
class Tls13ServerCredentials extends ServerCredentials {
  constructor(context: SecureContextOptions) {
    super(
      { requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3" },
      { ...context, minVersion: "TLSv1.3" },
    );
  }

  override _equals(other: ServerCredentials): boolean {
    return other === this;
  }
}

export function linkServerCredentials(files: TlsFiles): ServerCredentials {
  return new Tls13ServerCredentials(read(files));
}
