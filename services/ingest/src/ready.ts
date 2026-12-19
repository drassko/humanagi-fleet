/**
 * The readiness file (F-12 §14): the Compose health check reads it. Unlike
 * robot-link's, ingest is not ready while the certificate cache is empty or
 * stale, or the bucket check failed: it fails closed (§7).
 */
import { writeFileSync } from "node:fs";
import type { CacheState } from "@humanagi/robot-identity/cache";

export interface Readiness {
  state: CacheState;
  ageMs: number | undefined;
  bucket: boolean;
  streams: number;
}

/** Ready: a fresh certificate list and a reachable bucket. */
export function isReady(r: Pick<Readiness, "state" | "bucket">): boolean {
  return r.state === "fresh" && r.bucket;
}

export function startReadiness(path: string, read: () => Readiness, everyMs = 5_000): () => void {
  const write = (): void => {
    try {
      const r = read();
      writeFileSync(path, JSON.stringify({ ...r, ready: isReady(r), at: Date.now() }));
    } catch {
      // The health check then reports unhealthy, which is the signal wanted.
    }
  };
  write();
  const timer = setInterval(write, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
