// Synthetic test data: POI ids, node numbers and lengths are made up (CLAUDE.md §5.2).
import type { RouteValidity, StoredLeg } from "@humanagi/shared/routes";
import { describe, expect, it } from "vitest";
import { compareRoutes, lcs, type CompareSide } from "./compare";

const leg = (nodes: number[], lengthM = 10, timeS = 20): StoredLeg => ({
  from: nodes[0] ?? 0,
  to: nodes.at(-1) ?? 0,
  nodes,
  anchors: [nodes.at(-1) ?? 0],
  hops: [],
  lengthM,
  timeS,
});
const side = (
  ids: string[],
  legs?: StoredLeg[],
  via: Record<string, number[]> = {},
): CompareSide => ({
  stops: ids.map((poiId) => ({ poiId, via: via[poiId] ?? [] })),
  endVia: [],
  legs: legs ?? [...ids, "end"].map((_, k) => leg([k, k + 1])),
});
const validity = (state: RouteValidity["state"], timeS: number | null = 99): RouteValidity => ({
  state,
  mapVersion: 7,
  engineVersion: 1,
  reasons: [],
  notes: [],
  timeS,
  checkedAt: null,
});

describe("compare (F-17b TP §10)", () => {
  it("finds the longest common subsequence", () => {
    expect(lcs(["a", "b", "c", "d"], ["b", "a", "c", "d"])).toEqual(["b", "c", "d"]);
  });

  it("adding one stop at the front moves nothing", () => {
    const c = compareRoutes(side(["x", "a", "b"]), side(["a", "b"]), validity("valid"));
    expect(c).toMatchObject({ added: ["x"], removed: [], moved: [] });
  });

  it("two swapped stops are moved; a removed stop is listed", () => {
    const c = compareRoutes(side(["b", "a", "c"]), side(["a", "b", "c", "d"]), validity("valid"));
    expect(c.removed).toEqual(["d"]);
    expect(c.moved).toHaveLength(1);
  });

  it("matches legs by stop pair: a changed path, and via-points changed on the same path", () => {
    const shared = [leg([0, 1]), leg([1, 2]), leg([2, 0])];
    const changed = compareRoutes(
      side(["a", "b"], [leg([0, 1]), leg([1, 5, 2]), leg([2, 0])]),
      side(["a", "b"], shared),
      validity("valid"),
    );
    expect(changed.legs).toEqual([{ from: "a", to: "b", kind: "changed" }]);
    const viaOnly = compareRoutes(
      side(["a", "b"], shared, { b: [1] }),
      side(["a", "b"], shared),
      validity("valid"),
    );
    expect(viaOnly.legs).toEqual([{ from: "a", to: "b", kind: "via_only" }]);
  });

  it("gives the version's time only when it is valid on the current version", () => {
    const d = side(["a"]);
    expect(compareRoutes(d, side(["a"]), validity("valid", 42)).timeS).toEqual({
      draft: 40,
      version: 42,
      unavailable: null,
    });
    expect(compareRoutes(d, side(["a"]), validity("needs_replan")).timeS.unavailable).toBe(
      "needs re-plan",
    );
    expect(compareRoutes(d, side(["a"]), validity("evaluating")).timeS.unavailable).toBe(
      "unavailable",
    );
    expect(compareRoutes(d, side(["a"]), validity("tables_unavailable")).timeS.version).toBeNull();
  });

  it("after a re-map compares stops and distances only", () => {
    const c = compareRoutes(side(["a", "x"]), side(["a"]), validity("map_replaced", null));
    expect(c).toMatchObject({ mapReplaced: true, added: ["x"], legs: [] });
    expect(c.lengthM).toEqual({ draft: 30, version: 20 });
    expect(c.timeS.version).toBeNull();
  });
});
