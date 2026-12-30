// Synthetic test data: made-up node numbers (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import { LegCache, legKey } from "./leg-cache";

const leg = (from: number, to: number) => ({
  from,
  to,
  nodes: [from, to],
  anchors: [to],
  hops: [],
  lengthM: 1,
  timeS: 1,
});

describe("the leg cache (F-17b TP §10)", () => {
  it("keys legs by map version, ends and via-points", () => {
    expect(legKey(2, 1, [5, 6], 3)).toBe("2:1>5,6>3");
    const c = new LegCache();
    c.put(2, [5], leg(1, 3));
    expect(c.get(2, 1, [5], 3)).toEqual(leg(1, 3));
    expect(c.get(2, 1, [], 3)).toBeUndefined();
    expect(c.get(3, 1, [5], 3)).toBeUndefined();
  });

  it("remembers an unreachable leg as null", () => {
    const c = new LegCache();
    c.putUnreachable(2, 1, [9], 3);
    expect(c.get(2, 1, [9], 3)).toBeNull();
    expect(c.size).toBe(1);
  });

  it("only the latest edit's generation is current", () => {
    const c = new LegCache();
    const first = c.next();
    const second = c.next();
    expect(c.current(first)).toBe(false);
    expect(c.current(second)).toBe(true);
  });
});
