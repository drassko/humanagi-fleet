/**
 * ingest's counters (F-12 §14), logged as one `ingest.stats` line every 60 s
 * and reset, with the gauges main.ts passes and the p95 time from a file's
 * last chunk to VERIFIED.
 */
import type { Logger } from "@humanagi/shared";

export class Stats {
  private counts = new Map<string, number>();
  private latencies: number[] = [];
  private timer: NodeJS.Timeout | undefined;

  inc(name: string, by = 1): void {
    this.counts.set(name, (this.counts.get(name) ?? 0) + by);
  }

  get(name: string): number {
    return this.counts.get(name) ?? 0;
  }

  /** One file's time from its last chunk to VERIFIED, in ms. */
  latency(ms: number): void {
    this.latencies.push(ms);
  }

  /** The p95 of the latencies since the last call, then resets them; null when none. */
  takeP95(): number | null {
    if (this.latencies.length === 0) return null;
    const sorted = [...this.latencies].sort((a, b) => a - b);
    this.latencies = [];
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? null;
  }

  /** Logs the counters with the gauges every `everyMs`, then resets the counters. */
  start(log: Pick<Logger, "info">, gauges: () => Record<string, unknown>, everyMs = 60_000): void {
    this.timer = setInterval(() => {
      log.info(
        {
          event: "ingest.stats",
          ...gauges(),
          verify_p95_ms: this.takeP95(),
          counts: Object.fromEntries(this.counts),
        },
        "ingest stats",
      );
      this.counts.clear();
    }, everyMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
