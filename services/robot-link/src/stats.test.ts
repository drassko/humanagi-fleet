// robot-link's counters (F-08 §12): one robot_link.stats line a period, with
// the gauges, then the counters start again.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Stats } from "./stats.js";

afterEach(() => vi.useRealTimers());

describe("Stats", () => {
  it("counts, logs the counters with the gauges every period, and resets them", () => {
    vi.useFakeTimers();
    const info = vi.fn();
    const s = new Stats();
    s.inc("commands.sent");
    s.inc("telemetry.sent", 200);
    expect(s.get("telemetry.sent")).toBe(200);
    s.start({ info }, () => ({ connected: 2 }), 1_000);
    vi.advanceTimersByTime(1_000);
    expect(info).toHaveBeenCalledWith(
      {
        event: "robot_link.stats",
        connected: 2,
        counts: { "commands.sent": 1, "telemetry.sent": 200 },
      },
      "robot-link stats",
    );
    expect(s.get("commands.sent")).toBe(0);
    s.stop();
    vi.advanceTimersByTime(5_000);
    expect(info).toHaveBeenCalledTimes(1);
  });
});
