// Zone compilation (F-15a design §6; plan item 18) on site C's real graph with
// a synthetic speed zone, and on small synthetic cases.
import { describe, expect, it } from "vitest";
import { compileEdgeSettings } from "./compile.js";
import type { MapDocument } from "./document.js";
import { setEdge, updateZone } from "./edit.js";
import { siteDocument, siteWithLayers } from "./test-support.js";

const ZONE = "6f1c2a3b-4d5e-4f60-8a71-0b2c3d4e5f61";

describe("compileEdgeSettings", () => {
  it("an edge with no speed in a 0.3 m/s zone gets min(zone, the assumed 0.5 m/s)", () => {
    const r = compileEdgeSettings(siteWithLayers("site-c"));
    expect(r.edgeSettings).toContainEqual({ nodes: [2, 3], speed: 0.3 });
    // The corridor (0.7 m each side) also reaches the edges that end near the zone.
    expect(r.edges.filter((e) => e.zones.includes(ZONE)).map((e) => `${e.a}-${e.b}`)).toEqual([
      "1-2",
      "2-3",
      "3-4",
    ]);
    expect(r.summary.compiledEdges).toBe(3);
  });

  it("an edge authored at 0.8 in a 0.7 zone gets 0.7; one at 0.2 keeps 0.2", () => {
    let doc: MapDocument = updateZone(siteWithLayers("site-c"), ZONE, { speedLimitMps: 0.7 });
    doc = setEdge(doc, 2, 3, { speed: 0.8 });
    doc = setEdge(doc, 1, 2, { speed: 0.2 });
    const r = compileEdgeSettings(doc);
    expect(r.edgeSettings).toContainEqual({ nodes: [2, 3], speed: 0.7 });
    expect(r.edgeSettings).toContainEqual({ nodes: [1, 2], speed: 0.2 });
    // 3-4 has no speed: min(0.7, the assumed 0.5).
    expect(r.edgeSettings).toContainEqual({ nodes: [3, 4], speed: 0.5 });
  });

  it("plain edges get no entry; blind edges get one with or without a speed", () => {
    const plain = compileEdgeSettings(siteDocument("site-c"));
    expect(plain.edgeSettings).toEqual([]);
    const blind = compileEdgeSettings(setEdge(siteDocument("site-c"), 0, 1, { blind: true }));
    expect(blind.edgeSettings).toEqual([{ nodes: [0, 1], blind: true }]);
    expect(blind.summary.blindEdges).toEqual([[0, 1]]);
  });

  it("speeds clamp to the robot's 0.1–1.0 m/s and the summary lists speeds raised against the base", () => {
    const base = siteWithLayers("site-c");
    const raised = updateZone(base, ZONE, { speedLimitMps: 0.45 });
    const r = compileEdgeSettings(raised, base);
    expect(r.summary.speedsRaised).toContainEqual({ a: 2, b: 3, from: 0.3, to: 0.45 });
    const fast = compileEdgeSettings(setEdge(siteDocument("site-c"), 0, 1, { speed: 1.0 }));
    expect(fast.edgeSettings).toEqual([{ nodes: [0, 1], speed: 1 }]);
  });
});
