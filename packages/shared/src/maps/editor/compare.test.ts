// Comparison and the robot review's three-way merge (F-15a design §10, CUJ 2;
// plan item 18): site C's real graph with synthetic robot edits.
import { describe, expect, it } from "vitest";
import { compare, taskChanges, threeWay } from "./compare.js";
import type { DocPoi } from "./document.js";
import { addNode, connect, moveNode } from "./edit.js";
import { robotDocument, siteDocument } from "./test-support.js";

const base = siteDocument("site-c");
const none = new Set<number>();

describe("compare", () => {
  it("lists the robot's changes with stable keys (CUJ 2)", () => {
    const keys = compare(base, robotDocument(base, "q03"), { robotFields: true }).map(
      (c) => `${c.key}:${c.kind}`,
    );
    expect(keys).toEqual([
      "node:1000:added",
      "edge:1-3:added",
      "settings:2-3:changed",
      "edge:2-1000:added",
      "edge:3-1000:added",
    ]);
  });

  it("counts a node as moved only past 1 cm", () => {
    const n = base.nodes[3]!;
    const nudged = moveNode(base, n.id, { x: n.x + 0.005, y: n.y, z: n.z }, { zSource: "robot" });
    expect(compare(base, nudged)).toEqual([]);
    const moved = moveNode(base, n.id, { x: n.x + 0.05, y: n.y, z: n.z }, { zSource: "robot" });
    expect(compare(base, moved).map((c) => c.kind)).toEqual(["moved"]);
  });
});

describe("threeWay", () => {
  it("takes a robot's changes onto an unchanged draft", () => {
    const r = threeWay(base, base, robotDocument(base, "q03"), {
      window: { start: 1000, end: 2000 },
      publishedIds: none,
    });
    expect(r.changes.map((c) => c.key)).toContain("node:1000");
    expect(r.conflicts).toEqual([]);
    expect(r.outsideWindow).toEqual([]);
  });

  it("two robots from one export: the second's changes after the first is accepted", () => {
    const q03 = robotDocument(base, "q03");
    const r = threeWay(base, q03, robotDocument(base, "q04"), {
      window: { start: 2000, end: 3000 },
      publishedIds: none,
    });
    expect(r.conflicts).toEqual([]);
    expect(r.changes.map((c) => `${c.key}:${c.kind}`)).toEqual([
      "node:2000:added",
      "edge:4-16:removed",
      "edge:4-2000:added",
    ]);
  });

  it("lists ids a robot created outside its window", () => {
    const r = threeWay(base, base, robotDocument(base, "q03"), {
      window: { start: 3000, end: 4000 },
      publishedIds: none,
    });
    expect(r.outsideWindow).toEqual([1000]);
  });

  it("splits collisions into draft-only and published", () => {
    const draft = addNode(base, () => 1000, { x: 1, y: 1, z: 0 }).doc;
    const robot = robotDocument(base, "q03");
    const opts = { window: { start: 1000, end: 2000 } };
    expect(threeWay(base, draft, robot, { ...opts, publishedIds: none }).collisions).toEqual({
      draftOnly: [1000],
      published: [],
    });
    expect(
      threeWay(base, draft, robot, { ...opts, publishedIds: new Set([1000]) }).collisions,
    ).toEqual({
      draftOnly: [],
      published: [1000],
    });
  });

  it("a conflict when both sides changed one edge, and when a stale robot tab drops a node the draft has connected", () => {
    const draft = connect(base, 1, 3, { speed: 0.4 });
    const both = threeWay(base, draft, robotDocument(base, "q03"), {
      window: { start: 1000, end: 2000 },
      publishedIds: none,
    });
    expect(both.conflicts.map((c) => `${c.key}:${c.reason}`)).toEqual(["edge:1-3:both_changed"]);

    // The base already has node 1000 (an accepted review); the draft connects it to node 5;
    // the robot's web editor writes back an older document without it.
    const accepted = robotDocument(base, "q03");
    const connected = connect(accepted, 1000, 5);
    const stale = threeWay(accepted, connected, base, { window: null, publishedIds: none });
    expect(stale.conflicts.map((c) => `${c.key}:${c.reason}`)).toEqual([
      "node:1000:deleted_but_connected",
    ]);
  });
});

describe("capture settings in compare (F-15d TP §7)", () => {
  const poi: DocPoi = {
    id: "7a000000-0000-4000-8000-000000000001",
    nodeId: 3,
    name: "Burner pipe",
    sensorPlatformType: { id: "humanagi.a2w-inspection-kit", major: 1 },
    aim: [{ capture: ["thermal", "visual"] }],
    tasks: {
      thermal: { action: "capture", params: { emissivity: 0.85, frames: 5 } },
      visual: { action: "capture", params: { roi: null } },
    },
  };
  const withPoi = (p: DocPoi) => ({ ...siteDocument("site-c"), pois: [p] });

  it("ignores key order, which jsonb does not keep", () => {
    const reordered: DocPoi = {
      ...poi,
      tasks: {
        visual: { params: { roi: null }, action: "capture" },
        thermal: { action: "capture", params: { frames: 5, emissivity: 0.85 } },
      },
    };
    expect(compare(withPoi(poi), withPoi(reordered))).toEqual([]);
  });

  it("lists each changed setting", () => {
    const after: DocPoi = {
      ...poi,
      tasks: { thermal: { action: "capture", params: { emissivity: 0.9 } } },
    };
    expect(compare(withPoi(poi), withPoi(after)).map((c) => c.kind)).toEqual(["changed"]);
    expect(taskChanges(poi, after)).toEqual([
      { slot: "thermal", param: "emissivity", before: 0.85, after: 0.9 },
      { slot: "thermal", param: "frames", before: 5, after: undefined },
      { slot: "visual", param: "roi", before: null, after: undefined },
    ]);
  });
});
