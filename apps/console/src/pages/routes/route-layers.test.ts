// Synthetic test data: a made-up three-node line (CLAUDE.md §5.2).
/** The route layers' geometry (F-17a plan item 18): paths per leg, arrows per hop, numbered stops. */
import { describe, expect, it } from "vitest";
import type { MapColours } from "@humanagi/design-system";
import {
  lockMarks,
  routeArrows,
  routeLayers,
  routePaths,
  stopMarks,
  viaMarks,
} from "./route-layers";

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

  it("rings the selected stop in accent, on a layer of its own", () => {
    const accent: [number, number, number, number] = [1, 2, 3, 255];
    const colours = { accent, free: [9, 9, 9, 255] } as unknown as MapColours;
    const ring = routeLayers([leg([0, 1, 2])], [1, 2], NODES, 1, colours).find(
      (l) => l.id === "route-stop-ring",
    );
    expect(ring?.props.data).toEqual([{ n: 2, x: 2, y: 2, selected: true }]);
    expect((ring?.props as { getLineColor?: unknown }).getLineColor).toEqual(accent);
  });

  it("marks via-points and puts a lock at the middle of each locked leg (F-17b)", () => {
    expect(viaMarks([1, 9], NODES)).toEqual([{ x: 2, y: 0 }]);
    const paths = routePaths([leg([0, 1]), leg([1, 2])], NODES);
    expect(lockMarks(paths, [1])).toEqual([{ x: 2, y: 1 }]);
    expect(lockMarks(paths, [5])).toEqual([]);
  });

  it("draws the via, lock and compare layers only when asked, the compare line neutral", () => {
    const accent: [number, number, number, number] = [1, 2, 3, 255];
    const neutral: [number, number, number, number] = [4, 5, 6, 255];
    const colours = { accent, neutral, free: [9, 9, 9, 255] } as unknown as MapColours;
    const plain = routeLayers([leg([0, 1, 2])], [1], NODES, null, colours).map((l) => l.id);
    expect(plain).not.toContain("route-compare");
    const layers = routeLayers([leg([0, 1, 2])], [1], NODES, null, colours, {
      vias: [1],
      lockedLegs: [0],
      compare: { legs: [leg([0, 2])], nodes: NODES },
    });
    const byId = new Map(layers.map((l) => [l.id, l]));
    expect(byId.get("route-vias")?.props.data).toEqual([{ x: 2, y: 0 }]);
    expect((byId.get("route-locks")?.props.data as unknown[]).length).toBe(1);
    const compare = byId.get("route-compare");
    expect((compare?.props as { getColor?: unknown }).getColor).toEqual(neutral);
    expect(layers[0]?.id).toBe("route-compare");
  });
});
