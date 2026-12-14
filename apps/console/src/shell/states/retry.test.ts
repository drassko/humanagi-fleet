import { describe, expect, it } from "vitest";
import { nextDelay } from "./retry";

describe("nextDelay", () => {
  it("waits 10 s, ±20 %", () => {
    expect(nextDelay(() => 0)).toBe(8_000);
    expect(nextDelay(() => 0.5)).toBe(10_000);
    expect(nextDelay(() => 0.999_999)).toBe(12_000);
  });

  it("stays within the bounds for any random value", () => {
    for (let i = 0; i < 1_000; i += 1) {
      const delay = nextDelay();
      expect(delay).toBeGreaterThanOrEqual(8_000);
      expect(delay).toBeLessThanOrEqual(12_000);
    }
  });
});
