import { describe, expect, it } from "vitest";

import { viaProblemMessage, viaProblems } from "./via.js";

const has = (id: number) => id < 100;

describe("viaProblems (F-17b TP §3)", () => {
  it("accepts a valid list, docks and other stops' nodes included", () => {
    expect(viaProblems(has, 1, [2, 3, 0], 4)).toBeNull();
    expect(viaProblems(has, 1, [], 4)).toBeNull();
  });

  it("names a node not in the version", () => {
    expect(viaProblems(has, 1, [2, 150], 4)).toEqual({ rule: "not_in_version", index: 1 });
  });

  it("refuses a via-point equal to either end of its leg", () => {
    expect(viaProblems(has, 1, [1], 4)).toEqual({ rule: "equals_end", index: 0 });
    expect(viaProblems(has, 1, [2, 4], 4)).toEqual({ rule: "equals_end", index: 1 });
  });

  it("skips the end rule for an unknown end", () => {
    expect(viaProblems(has, null, [1], 4)).toBeNull();
    expect(viaProblems(has, 1, [4], null)).toBeNull();
  });

  it("refuses consecutive repeats but not a later return", () => {
    expect(viaProblems(has, 1, [2, 2], 4)).toEqual({ rule: "repeated", index: 1 });
    expect(viaProblems(has, 1, [2, 3, 2], 4)).toBeNull();
  });

  it("refuses more than eight", () => {
    expect(viaProblems(has, 1, [2, 3, 5, 6, 7, 8, 9, 10, 11], 4)).toEqual({
      rule: "too_many",
      index: 8,
    });
  });

  it("words each rule", () => {
    expect(viaProblemMessage({ rule: "not_in_version", index: 0 }, [150])).toBe(
      "Via-point node 150 is not in this map version.",
    );
    expect(viaProblemMessage({ rule: "too_many", index: 8 }, [])).toBe(
      "A leg can have at most 8 via-points.",
    );
  });
});
