// The robot's clock estimate by round trip (packages/proto/README.md, "Time").
// The robot never compares the platform's wall-clock time with its own.

export const ACCEPT_HALF_RTT_MS = 10_000;
export const WINDOW_MS = 5 * 60_000;
const FAST_PROBE_MS = 1_000;
const FAST_PROBE_TRIES = 20;
const SLOW_PROBE_MS = 5_000;
const STEADY_PROBE_MS = 30_000;

interface Sample {
  rttMs: number;
  offsetMs: number;
  receivedAt: number;
}

export class ClockEstimator {
  private samples: Sample[] = [];
  private triesWithoutSample = 0;
  private accepted = false;

  /** @param now the robot's monotonic clock in milliseconds */
  constructor(private readonly now: () => number) {}

  /** Records a probe being sent; returns its t0. */
  probe(): number {
    this.triesWithoutSample += 1;
    return Math.round(this.now());
  }

  /** Delay before the next probe: 1 s for 20 tries, then 5 s until a sample is accepted, then 30 s. */
  nextProbeDelayMs(): number {
    if (this.current()) return STEADY_PROBE_MS;
    return this.triesWithoutSample < FAST_PROBE_TRIES ? FAST_PROBE_MS : SLOW_PROBE_MS;
  }

  /**
   * Takes a ClockSample. `t0` is the echoed probe time; `platformMs` the
   * platform's time when it answered. Returns whether the sample is accepted.
   */
  onSample(t0: number, platformMs: number): boolean {
    const t1 = this.now();
    const rttMs = t1 - t0;
    if (rttMs < 0 || rttMs / 2 >= ACCEPT_HALF_RTT_MS) return false;
    this.samples.push({ rttMs, offsetMs: platformMs - (t0 + t1) / 2, receivedAt: t1 });
    this.accepted = true;
    this.triesWithoutSample = 0;
    return true;
  }

  /** The accepted sample with the smallest round trip from the last 5 minutes. */
  current(): Sample | undefined {
    const since = this.now() - WINDOW_MS;
    this.samples = this.samples.filter((s) => s.receivedAt >= since);
    let best: Sample | undefined;
    for (const s of this.samples) if (!best || s.rttMs < best.rttMs) best = s;
    return best;
  }

  /**
   * A command's age in milliseconds, favouring the command by half the round
   * trip; undefined when there is no estimate (CLOCK_UNKNOWN).
   */
  ageMs(receivedAt: number, issuedAtMs: number): number | undefined {
    const s = this.current();
    if (!s) {
      this.markUnknown();
      return undefined;
    }
    return receivedAt + s.offsetMs - issuedAtMs - s.rttMs / 2;
  }

  /** After a CLOCK_UNKNOWN the robot probes every 1 s again. */
  markUnknown(): void {
    if (this.accepted) {
      this.accepted = false;
      this.triesWithoutSample = 0;
    }
  }

  /** Estimates are discarded on reconnect. */
  reset(): void {
    this.samples = [];
    this.triesWithoutSample = 0;
    this.accepted = false;
  }
}
