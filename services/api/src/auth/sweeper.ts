/**
 * Deletes ended sessions every 10 minutes (F-04, Technical Plan §1), the same
 * pattern as F-05's anchor runner: a timer inside the API process.
 */
import type { Logger } from "@humanagi/shared";
import type { Db } from "../db/index.js";

export const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

export interface Sweeper {
  stop(): Promise<void>;
  /** One sweep now (tests). */
  runOnce(): Promise<number>;
}

export function startSweeper(options: {
  db: Pick<Db, "sessionSweep">;
  logger: Pick<Logger, "info" | "warn">;
  idleS: number;
  now?: () => Date;
  intervalMs?: number;
}): Sweeper {
  const now = options.now ?? (() => new Date());
  let running: Promise<number> | undefined;

  async function runOnce(): Promise<number> {
    const deleted = await options.db.sessionSweep(now(), options.idleS);
    options.logger.info({ event: "auth.sessions_swept", deleted }, "ended sessions deleted");
    return deleted;
  }

  const timer = setInterval(() => {
    if (running !== undefined) return;
    running = runOnce()
      .catch((err: unknown) => {
        options.logger.warn({ err }, "session sweep failed; next run in 10 minutes");
        return 0;
      })
      .finally(() => {
        running = undefined;
      });
  }, options.intervalMs ?? SWEEP_INTERVAL_MS);
  timer.unref();

  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
    runOnce,
  };
}
