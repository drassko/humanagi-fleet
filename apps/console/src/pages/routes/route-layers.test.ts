// Synthetic test data: a made-up three-node line (CLAUDE.md §5.2).
/** The route layers' geometry (F-17a plan item 18): paths per leg, arrows per hop, numbered stops. */
import { describe, expect, it } from "vitest";
import { routeArrows, routePaths, stopMarks } from "./route-layers";

const NODES = new Map([
  [0, { x: 0, y: 0 }],
  [1, { x: 2, y: 0 }],
  [2, { x: 2, y: 2 }],
]);
const leg = (nodes: number[]) => ({
  from: nodes[0] ?? 0,
  to: nodes.at(-1) ?? 0,
  nodes,
  anchors: [],
  hops: [],
  lengthM: 0,
  timeS: 0,
});

describe("route layers", () => {
  it("draws one polyline per leg in map metres", () => {
    expect(routePaths([leg([0, 1, 2])], NODES)).toEqual([
      [
        [0, 0],
        [2, 0],
        [2, 2],
      ],
    ]);
  });

  it("puts one arrow mid-hop, pointing along it", () => {
    const arrows = routeArrows(routePaths([leg([0, 1, 2])], NODES));
    expect(arrows).toEqual([
      { x: 1, y: 0, angle: 0 },
      { x: 2, y: 1, angle: 90 },
    ]);
  });

  it("numbers the stops in order and marks the selected one", () => {
    expect(stopMarks([1, 2], NODES, 1)).toEqual([
      { n: 1, x: 2, y: 0, selected: false },
      { n: 2, x: 2, y: 2, selected: true },
    ]);
    expect(stopMarks([9], NODES, null)).toEqual([]);
  });
});
