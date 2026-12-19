import { describe, expect, it, vi } from "vitest";
import { Stats } from "./stats.js";

describe("Stats", () => {
  it("counts, and takes the p95 latency once", () => {
    const s = new Stats();
    s.inc("chunks");
    s.inc("chunks", 2);
    expect(s.get("chunks")).toBe(3);
    for (let i = 1; i <= 100; i += 1) s.latency(i);
    expect(s.takeP95()).toBe(95);
    expect(s.takeP95()).toBeNull();
  });

  it("logs one line per period with the gauges, then resets the counters", () => {
    vi.useFakeTimers();
    try {
      const lines: Record<string, unknown>[] = [];
      const s = new Stats();
      s.start(
        { info: (o: Record<string, unknown>) => lines.push(o) } as never,
        () => ({ open: 2 }),
        1_000,
      );
      s.inc("files_verified");
      vi.advanceTimersByTime(1_000);
      vi.advanceTimersByTime(1_000);
      s.stop();
      expect(lines[0]).toMatchObject({
        event: "ingest.stats",
        open: 2,
        counts: { files_verified: 1 },
      });
      expect(lines[1]).toMatchObject({ counts: {} });
    } finally {
      vi.useRealTimers();
    }
  });
});
