// Shared helpers for ingest's unit tests (dev and CI only), as robot-link's.
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CERTS_DIR, ROBOT_IDS, TENANT_ID } from "./setup/certs.js";

export { CERTS_DIR, ROBOT_IDS, TENANT_ID };
export const SITE_ID = "5e000000-0000-4000-8000-000000000001";

export const SERVER_TLS = {
  ca: join(CERTS_DIR, "root.pem"),
  cert: join(CERTS_DIR, "servers", "robot-link", "cert.pem"),
  key: join(CERTS_DIR, "servers", "robot-link", "key.pem"),
};

export const robotFiles = (name: string): { ca: string; cert: string; key: string } => ({
  ca: join(CERTS_DIR, "root.pem"),
  cert: join(CERTS_DIR, "robots", name, "cert.pem"),
  key: join(CERTS_DIR, "robots", name, "key.pem"),
});

export const negativeFiles = (name: string): { ca: string; cert: string; key: string } => ({
  ca: join(CERTS_DIR, "root.pem"),
  cert: join(CERTS_DIR, "negatives", name, "cert.pem"),
  key: join(CERTS_DIR, "negatives", name, "key.pem"),
});

/** The DER of the first certificate in a PEM file. */
export function leafDer(path: string): Buffer {
  return Buffer.from(new X509Certificate(readFileSync(path)).raw);
}

export function fingerprintOf(path: string): Buffer {
  return createHash("sha256").update(leafDer(path)).digest();
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await sleep(20);
  }
}
