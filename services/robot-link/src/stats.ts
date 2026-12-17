/**
 * robot-link's counters (F-08 §12), logged as one `robot_link.stats` line every
 * 60 s and reset. Product phase 2's monitoring reads these lines.
 */
import type { Logger } from "@humanagi/shared";

export class Stats {
  private counts = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;

  inc(name: string, by = 1): void {
    this.counts.set(name, (this.counts.get(name) ?? 0) + by);
  }

  get(name: string): number {
    return this.counts.get(name) ?? 0;
  }

  /** Logs the counters with the gauges every `everyMs`, then resets the counters. */
  start(log: Pick<Logger, "info">, gauges: () => Record<string, unknown>, everyMs = 60_000): void {
    this.timer = setInterval(() => {
      log.info(
        { event: "robot_link.stats", ...gauges(), counts: Object.fromEntries(this.counts) },
        "robot-link stats",
      );
      this.counts.clear();
    }, everyMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
