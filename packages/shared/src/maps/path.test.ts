import { describe, expect, it } from "vitest";
import { joins, pathBreaks, STAND_IN_TOP_SPEED_MPS, type PathPoint } from "./path.js";

// Synthetic points (fixture policy: no real robot's motion).
const at = (s: number, x: number, y = 0): PathPoint => ({ t: s * 1000, x, y });
const lengths = (runs: PathPoint[][]) => runs.map((r) => r.length);

describe("pathBreaks (F-14a Technical Plan §5, F14a-D4)", () => {
  it("keeps points exactly 30 s apart joined, and breaks at 31 s", () => {
    expect(lengths(pathBreaks([at(0, 0), at(30, 1)]))).toEqual([2]);
    expect(lengths(pathBreaks([at(0, 0), at(31, 1)]))).toEqual([1, 1]);
  });

  it("keeps a 10 s gap with a 10 m move joined, and breaks one with a 40 m jump", () => {
    // Stand-in 2.0 m/s × 1.5 over 10 s allows 30 m.
    expect(lengths(pathBreaks([at(0, 0), at(10, 10)]))).toEqual([2]);
    expect(lengths(pathBreaks([at(0, 0), at(10, 40)]))).toEqual([1, 1]);
  });

  it("uses the model's top speed when known, and the stand-in when not", () => {
    const points = [at(0, 0), at(10, 40)];
    expect(lengths(pathBreaks(points, 3))).toEqual([2]); // 3 × 1.5 × 10 = 45 m
    expect(lengths(pathBreaks(points, null))).toEqual([1, 1]);
    expect(lengths(pathBreaks(points, 0))).toEqual([1, 1]);
    expect(STAND_IN_TOP_SPEED_MPS).toBe(2.0);
  });

  it("breaks on a jump at the same instant and on points out of order", () => {
    expect(joins(at(5, 0), at(5, 1), 2)).toBe(false);
    expect(joins(at(5, 0), at(5, 0), 2)).toBe(true);
    expect(joins(at(5, 0), at(4, 0), 2)).toBe(false);
  });

  it("returns several runs, keeping each point's extra fields", () => {
    const points = [
      { ...at(0, 0), h: 0.1 },
      { ...at(1, 1), h: 0.2 },
      { ...at(60, 1), h: 0.3 },
      { ...at(61, 2), h: 0.4 },
    ];
    const runs = pathBreaks(points);
    expect(runs.map((r) => r.map((p) => p.h))).toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
    ]);
    expect(pathBreaks([])).toEqual([]);
  });
});
