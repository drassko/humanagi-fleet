import { describe, expect, it } from "vitest";
import { TokenBucket } from "./budget.js";

describe("TokenBucket", () => {
  it("allows one second's budget at once, then refills at the rate", () => {
    let t = 0;
    const b = new TokenBucket(400, () => t);
    let taken = 0;
    while (b.take()) taken += 1;
    expect(taken).toBe(400);
    t += 100; // a tenth of a second refills 40
    taken = 0;
    while (b.take()) taken += 1;
    expect(taken).toBe(40);
  });

  it("never holds more than one second's budget", () => {
    let t = 0;
    const b = new TokenBucket(50, () => t);
    t += 60_000;
    let taken = 0;
    while (b.take()) taken += 1;
    expect(taken).toBe(50);
  });
});
