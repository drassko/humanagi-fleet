/**
 * The readiness file (F-08 §11): the Compose health check reads it, so no TLS
 * probe reaches the robot port (and no refusal is logged for one).
 */
import { writeFileSync } from "node:fs";
import type { CacheState } from "@humanagi/robot-identity/cache";

export interface Readiness {
  state: CacheState;
  ageMs: number | undefined;
  connected: number;
}

export function startReadiness(path: string, read: () => Readiness, everyMs = 5_000): () => void {
  const write = (): void => {
    try {
      writeFileSync(path, JSON.stringify({ ...read(), at: Date.now() }));
    } catch {
      // The health check then reports unhealthy, which is the signal wanted.
    }
  };
  write();
  const timer = setInterval(write, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
