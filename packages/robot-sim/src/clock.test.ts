import { describe, expect, it } from "vitest";
import { ClockEstimator } from "./clock.js";

function fake(): { now: () => number; set: (t: number) => void } {
  let t = 0;
  return { now: () => t, set: (v) => (t = v) };
}

describe("ClockEstimator", () => {
  it("computes the worked example of packages/proto/README.md", () => {
    const c = fake();
    const clock = new ClockEstimator(c.now);
    c.set(1_000);
    const t0 = clock.probe();
    c.set(1_200);
    expect(clock.onSample(t0, 50_000)).toBe(true);
    expect(clock.current()).toMatchObject({ rttMs: 200, offsetMs: 48_900 });
    // A stop request issued at 10,000 arrives at the robot's 2,000 ms.
    expect(clock.ageMs(2_000, 10_000)).toBe(40_800);
  });

  it("accepts a sample only while rtt / 2 is under 10 s", () => {
    const c = fake();
    const clock = new ClockEstimator(c.now);
    c.set(20_000);
    expect(clock.onSample(0, 5)).toBe(false);
    c.set(39_999);
    expect(clock.onSample(20_000, 5)).toBe(true);
  });

  it("prefers the smallest round trip and ages samples out after 5 minutes", () => {
    const c = fake();
    const clock = new ClockEstimator(c.now);
    c.set(1_000);
    clock.onSample(0, 100_000);
    c.set(2_100);
    clock.onSample(2_000, 200_000);
    expect(clock.current()?.rttMs).toBe(100);
    c.set(2_100 + 5 * 60_000 + 1);
    expect(clock.current()).toBeUndefined();
  });

  it("probes every 1 s, every 5 s after 20 tries, and every 30 s once accepted", () => {
    const c = fake();
    const clock = new ClockEstimator(c.now);
    const delays: number[] = [];
    for (let i = 0; i < 21; i += 1) {
      clock.probe();
      delays.push(clock.nextProbeDelayMs());
    }
    expect(delays.slice(0, 19).every((d) => d === 1_000)).toBe(true);
    expect(delays.slice(19)).toEqual([5_000, 5_000]);
    const t0 = clock.probe();
    c.set(t0 + 100);
    clock.onSample(t0, 1);
    expect(clock.nextProbeDelayMs()).toBe(30_000);
  });

  it("gives no age (CLOCK_UNKNOWN) before the first sample, and probes every 1 s again", () => {
    const c = fake();
    const clock = new ClockEstimator(c.now);
    expect(clock.ageMs(0, 0)).toBeUndefined();
    const t0 = clock.probe();
    c.set(t0 + 10);
    clock.onSample(t0, 1);
    c.set(10 * 60_000);
    expect(clock.ageMs(c.now(), 0)).toBeUndefined();
    expect(clock.nextProbeDelayMs()).toBe(1_000);
  });

  it("discards its estimate on reset", () => {
    const c = fake();
    const clock = new ClockEstimator(c.now);
    c.set(10);
    clock.onSample(0, 1);
    clock.reset();
    expect(clock.current()).toBeUndefined();
  });
});
