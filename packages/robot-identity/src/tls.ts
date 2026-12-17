/**
 * The robot link's TLS 1.3 server credentials and keepalive values (F-08, rule
 * 13; ADR-0043). Shared by robot-link and robot-sim's TestLinkServer, so the
 * test server runs with the production settings. Server-only.
 */
import { readFileSync } from "node:fs";
import type { SecureContextOptions } from "node:tls";
import { ServerCredentials } from "@grpc/grpc-js";

/** PEM files of one party: its CA chain, certificate and key. */
export interface TlsFiles {
  ca: string;
  cert: string;
  key: string;
}

/**
 * Keepalive on the robot link (F-08 §6, spike B): both sides ping every 10 s
 * and give up after 5 s, idle streams included. The server accepts client
 * pings as often as every 5 s, so the robots' 10 s pings are never refused.
 */
export const LINK_KEEPALIVE = Object.freeze({
  server: Object.freeze({
    "grpc.keepalive_time_ms": 10_000,
    "grpc.keepalive_timeout_ms": 5_000,
    "grpc.keepalive_permit_without_calls": 1,
    "grpc.http2.min_ping_interval_without_data_ms": 5_000,
  }),
  client: Object.freeze({
    "grpc.keepalive_time_ms": 10_000,
    "grpc.keepalive_timeout_ms": 5_000,
    "grpc.keepalive_permit_without_calls": 1,
  }),
});

function read(files: TlsFiles): SecureContextOptions {
  return {
    ca: readFileSync(files.ca),
    cert: readFileSync(files.cert),
    key: readFileSync(files.key),
  };
}

/**
 * Server credentials with their own TLS 1.3 minimum (not the process-wide
 * tls.DEFAULT_MIN_VERSION) and a required, verified client certificate.
 */
export class Tls13ServerCredentials extends ServerCredentials {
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
