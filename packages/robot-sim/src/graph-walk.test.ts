// The walk runs on the real site A graph (packages/shared/fixtures/maps/site-a,
// input 5); the motion itself is synthetic (F-14a Technical Plan §10).
import { describe, expect, it } from "vitest";
import { GraphWalker, loadGraph, parseGraph, type WalkGraph } from "./graph-walk.js";

const SITE_A = new URL("../../shared/fixtures/maps/site-a/graph.json", import.meta.url).pathname;

/** The distance from a point to the nearest edge of the graph. */
function distanceToGraph(g: WalkGraph, x: number, y: number): number {
  let best = Infinity;
  for (const a of g.nodes.values()) {
    for (const id of a.neighbors) {
      const b = g.nodes.get(id);
      if (b === undefined) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len2));
      best = Math.min(best, Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy)));
    }
  }
  return best;
}

const tiny = (graph: object) => new TextEncoder().encode(JSON.stringify(graph));
const node = (id: number, x: number, neighbors: number[]) => ({
  id,
  name: "",
  neighbors,
  pose: { x, y: 0, z: 0, q_w: 1, q_x: 0, q_y: 0, q_z: 0 },
});

describe("GraphWalker (F-14a plan item 47)", () => {
  it("stays on site A's edges, at the given speed", () => {
    const g = loadGraph(SITE_A);
    expect(g.graphId).toBe("");
    const walker = new GraphWalker(g, 0.8, 1);
    let last = walker.at(0);
    for (let t = 500; t <= 600_000; t += 500) {
      const p = walker.at(t);
      expect(distanceToGraph(g, p.x, p.y)).toBeLessThan(1e-6);
      // Never faster than 0.8 m/s (corners only shorten the straight line).
      expect(Math.hypot(p.x - last.x, p.y - last.y)).toBeLessThanOrEqual(0.4 + 1e-6);
      last = p;
    }
  });

  it("walks the same way for the same seed, and another way for another", () => {
    const g = loadGraph(SITE_A);
    const path = (seed: number) => {
      const w = new GraphWalker(g, 0.8, seed);
      return [60_000, 120_000, 180_000].map((t) => w.at(t));
    };
    expect(path(3)).toEqual(path(3));
    expect(path(3)).not.toEqual(path(4));
  });

  it("turns back at a dead end, heading along the edge", () => {
    // 0 — 1, 2 m apart: the walker can only go back and forth.
    const g = parseGraph(tiny({ graph: [node(0, 0, [1]), node(1, 2, [0])] }));
    const w = new GraphWalker(g, 1, 7);
    const first = w.at(0);
    const out = first.x === 0 ? 1 : -1;
    expect(w.at(1_000)).toEqual({ x: first.x + out, y: 0, heading: out > 0 ? 0 : Math.PI });
    // After 2 s it reached the end, then turns back.
    expect(w.at(3_000)).toEqual({ x: first.x + out, y: 0, heading: out > 0 ? Math.PI : 0 });
  });

  it("refuses a graph F-13 refuses, or one with nothing to walk", () => {
    expect(() => parseGraph(tiny({ nope: true }))).toThrow(/graph refused/);
    expect(() => parseGraph(tiny({ graph: [node(0, 0, [])] }))).toThrow("no edge to walk");
    expect(() => new GraphWalker(loadGraph(SITE_A), 0, 1)).toThrow("speed");
  });
});
