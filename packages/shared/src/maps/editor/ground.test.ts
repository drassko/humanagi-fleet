// The ground index reader (F-15a design §4; plan items 13 and 18) on a
// synthetic index in plan item 2's layout. The real sites' index is tested
// in the worker (workers/worker/tests/maps/test_grid.py).
import { describe, expect, it } from "vitest";
import { readGroundIndex } from "./ground.js";
import { groundIndexBytes } from "./test-support.js";

// Cells 0.5 m from (10, 20); robot height 0.4 m.
const index = readGroundIndex(
  groundIndexBytes({
    originX: 10,
    originY: 20,
    cellM: 0.5,
    sensorHeightM: 0.4,
    width: 4,
    height: 3,
    cells: { "0,0": [0], "1,0": [0, 2.5], "3,2": [-1] },
  }),
);

describe("the ground index", () => {
  it("reads the header and a cell's levels", () => {
    expect(index).toMatchObject({
      originX: 10,
      originY: 20,
      cellM: 0.5,
      width: 4,
      height: 3,
      algo: 3,
    });
    expect(index.sensorHeightM).toBeCloseTo(0.4, 6);
    expect(index.levelsAt(10.1, 20.1)).toEqual([0]);
    expect(index.levelsAt(9, 20)).toEqual([]);
  });

  it("one level: the node height is the level plus the robot height", () => {
    const h = index.heightFor(10.2, 20.2, 0.3);
    expect(h.kind).toBe("single");
    if (h.kind === "single") expect(h.z).toBeCloseTo(0.4, 6);
  });

  it("two levels within 3 m: the person chooses, nearest first", () => {
    const h = index.heightFor(10.7, 20.2, 2.6);
    expect(h.kind).toBe("choose");
    if (h.kind === "choose") {
      expect(h.candidates[0]).toBeCloseTo(2.9, 5);
      expect(h.candidates[1]).toBeCloseTo(0.4, 5);
    }
  });

  it("no level: no ground", () => {
    expect(index.heightFor(11.2, 20.2, 0)).toEqual({ kind: "none" });
  });

  it("on ground: the cell or one of its 8 neighbours within 0.3 m", () => {
    expect(index.onGround(10.2, 20.2, 0.6)).toBe(true);
    expect(index.onGround(10.2, 20.2, 0.8)).toBe(false);
    // Cell (2, 1) has no level, but its neighbour (3, 2) has -1 (+0.4 = -0.6).
    expect(index.onGround(11.2, 20.7, -0.6)).toBe(true);
    expect(index.onGround(11.6, 21.4, -0.5)).toBe(true);
    expect(index.onGround(20, 20, 0)).toBe(false);
  });

  it("refuses a file that isn't an index", () => {
    expect(() => readGroundIndex(new ArrayBuffer(10))).toThrow();
    expect(() => readGroundIndex(new ArrayBuffer(64))).toThrow(/ground index/);
  });
});
