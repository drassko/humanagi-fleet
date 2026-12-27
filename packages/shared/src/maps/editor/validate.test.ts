// Validation and the ratchet (F-15a design §5; plan item 18) on the real
// reduced graphs of sites A and C (CLAUDE.md §5.2) with synthetic zones
// (F15a-D22), and on small synthetic documents for the rules no site shows.
import { describe, expect, it } from "vitest";
import type { DocZone, MapDocument } from "./document.js";
import { addNode, connect, deleteNode } from "./edit.js";
import { identityOf, islands, ratchet, validate } from "./validate.js";
import { siteDocument, siteWithLayers } from "./test-support.js";

const square = (x0: number, y0: number, x1: number, y1: number) => ({
  type: "Polygon" as const,
  coordinates: [
    [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
      [x0, y0],
    ] as [number, number][],
  ],
});

function zone(
  kind: DocZone["kind"],
  geometry: DocZone["geometry"],
  extra: Partial<DocZone> = {},
): DocZone {
  return {
    id: "00000000-0000-4000-8000-00000000000" + String(Math.floor(Math.random() * 10)),
    kind,
    geometry,
    speedLimitMps: kind === "speed" ? 0.3 : null,
    zMin: null,
    zMax: null,
    name: null,
    ...extra,
  };
}

/** Two nodes 0 (0,0) and 1 (4,0), z 0, one edge. */
function line(): MapDocument {
  const node = (id: number, x: number) => ({
    id,
    name: null,
    x,
    y: 0,
    z: 0,
    zSource: "robot" as const,
    qW: 1,
    qX: 0,
    qY: 0,
    qZ: 0,
    dock: false,
  });
  return {
    nodes: [node(0, 0), node(1, 4)],
    edges: [{ a: 0, b: 1, speed: null, blind: false, direction: "both", costFactor: null }],
    zones: [],
    notes: [],
    pois: [],
    settings: { assumedRobotSpeedMps: 0.5 },
    extraKeys: [],
    header: { mapId: null, mapName: null, graphId: null, graphName: null },
  };
}

const rules = (doc: MapDocument) =>
  validate(doc)
    .map((f) => `${f.rule}:${f.id}:${f.severity}`)
    .sort();

describe("each rule", () => {
  it("an edge crossing a wall or a no-go zone blocks; a corridor near one warns", () => {
    const wall = zone("wall", {
      type: "LineString",
      coordinates: [
        [2, -1],
        [2, 1],
      ],
    });
    expect(rules({ ...line(), zones: [wall] })).toEqual(["edge_crosses_wall:edge:0-1:blocks"]);
    const nogo = zone("no_go", square(1.5, -0.5, 2.5, 0.5));
    expect(rules({ ...line(), zones: [nogo] })).toEqual(["edge_crosses_no_go:edge:0-1:blocks"]);
    const near = zone("no_go", square(1.5, 0.5, 2.5, 1.5));
    expect(rules({ ...line(), zones: [near] })).toEqual([
      "corridor_touches_no_go:edge:0-1:warning",
    ]);
    const far = zone("no_go", square(1.5, 1.0, 2.5, 2.0));
    expect(rules({ ...line(), zones: [far] })).toEqual([]);
  });

  it("a height band limits a zone to the nodes inside it", () => {
    const banded = zone("no_go", square(-0.5, -0.5, 0.5, 0.5), { zMin: 3, zMax: 5 });
    expect(rules({ ...line(), zones: [banded] })).toEqual([]);
    const level = zone("no_go", square(-0.5, -0.5, 0.5, 0.5), { zMin: -1, zMax: 1 });
    expect(rules({ ...line(), zones: [level] })).toContain("node_in_no_go:node:0:blocks");
    const wall = zone(
      "wall",
      {
        type: "LineString",
        coordinates: [
          [2, -1],
          [2, 1],
        ],
      },
      { zMin: 3, zMax: null },
    );
    expect(rules({ ...line(), zones: [wall] })).toEqual([]);
  });

  it("a speed zone below 0.1 m/s and a zone that crosses itself block", () => {
    const slow = zone("speed", square(10, 10, 11, 11), { speedLimitMps: 0.05 });
    expect(rules({ ...line(), zones: [slow] })).toEqual([
      `speed_limit_too_low:zone:${slow.id}:blocks`,
    ]);
    const bow = zone("no_go", {
      type: "Polygon",
      coordinates: [
        [
          [10, 10],
          [12, 12],
          [12, 10],
          [10, 12],
          [10, 10],
        ],
      ],
    });
    expect(rules({ ...line(), zones: [bow] })).toEqual([
      `zone_self_intersects:zone:${bow.id}:blocks`,
    ]);
  });

  it("a missing node 0, islands and repeated names are inheritable", () => {
    const doc = line();
    const named: MapDocument = {
      ...doc,
      nodes: doc.nodes.map((n) => ({ ...n, name: "dock" })),
    };
    expect(rules(named)).toEqual([
      "duplicate_name:node:0:inheritable",
      "duplicate_name:node:1:inheritable",
    ]);
    const lonely = addNode(doc, () => 7, { x: 10, y: 10, z: 0 }).doc;
    expect(rules(lonely)).toEqual(["island:node:7:inheritable"]);
    const noHome: MapDocument = {
      ...lonely,
      nodes: lonely.nodes.filter((n) => n.id !== 0),
      edges: [],
    };
    // Islands are measured from the lowest id when node 0 is absent.
    expect(rules(noHome)).toEqual([
      "island:node:7:inheritable",
      "node_zero_missing:node:0:inheritable",
    ]);
  });

  it("a blind edge inside a zone warns", () => {
    const blind: MapDocument = { ...line(), edges: [{ ...line().edges[0]!, blind: true }] };
    const slow = zone("speed", square(1, -0.5, 3, 0.5));
    expect(rules({ ...blind, zones: [slow] })).toEqual(["blind_edge_in_zone:edge:0-1:warning"]);
  });
});

describe("the real sites", () => {
  it("site C with its synthetic layers has no blocking finding", () => {
    expect(validate(siteWithLayers("site-c")).filter((f) => f.severity === "blocks")).toEqual([]);
  });

  it("site A's islands are inherited from its imported base, one node at a time", () => {
    const base = siteDocument("site-a");
    const baseFindings = validate(base);
    const islandIds = islands(base);
    expect(islandIds.length).toBeGreaterThan(1);
    const first = ratchet(validate(base), baseFindings);
    expect(first.blocking).toEqual([]);
    expect(first.inheritable.map((f) => f.id)).toEqual(
      expect.arrayContaining(islandIds.map((id) => `node:${id}`)),
    );

    // Deleting one island node leaves the others inherited.
    const fewer = deleteNode(base, islandIds[0]!);
    const after = ratchet(validate(fewer), baseFindings);
    expect(after.blocking).toEqual([]);
    expect(after.inheritable.filter((f) => f.rule === "island").map((f) => f.id)).toEqual(
      islandIds.slice(1).map((id) => `node:${id}`),
    );

    // A new island node blocks.
    const added = addNode(base, () => 90_000, { x: 100, y: 100, z: 0 }).doc;
    const blocked = ratchet(validate(added), baseFindings);
    expect(blocked.blocking.map(identityOf)).toEqual(["island:node:90000"]);

    // Connecting it fixes it.
    const joined = connect(added, 90_000, 0);
    expect(ratchet(validate(joined), baseFindings).blocking).toEqual([]);
  });

  it("validates site A in under 100 ms", () => {
    const doc = siteWithLayers("site-a");
    validate(doc);
    const started = performance.now();
    validate(doc);
    expect(performance.now() - started).toBeLessThan(100);
  });
});
