// The legacy pose graph checks and route rows (F-13 design §3, §4) on the
// real reduced fixtures (packages/shared/fixtures/maps, CLAUDE.md §5.2) and on
// small synthetic graphs for the rules no fixture shows.
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkPoseGraph,
  MAX_GRAPH_EDGES,
  MAX_GRAPH_FILE_BYTES,
  MAX_GRAPH_NODES,
  validateRouteRows,
  validateWarnings,
  type GraphCheck,
  type PoseGraph,
} from "./index.js";
import { expectedPcdSize, readPcdHeader } from "./pcd-header.js";

const FIXTURES = fileURLToPath(new URL("../../fixtures/maps/", import.meta.url));
const file = (path: string): Uint8Array => readFileSync(FIXTURES + path);
const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

function ok(result: GraphCheck) {
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.refusals)}`);
  return result;
}
const codes = (result: { warnings: { code: string }[] }) => result.warnings.map((w) => w.code);

/** A small synthetic graph: a line of `n` nodes, symmetric neighbours. */
function line(n: number, extra: Partial<PoseGraph> = {}): PoseGraph {
  return {
    graph: Array.from({ length: n }, (_, i) => ({
      id: i,
      name: "",
      neighbors: [i - 1, i + 1].filter((j) => j >= 0 && j < n),
      pose: { x: i, y: 0, z: 0, q_w: 1, q_x: 0, q_y: 0, q_z: 0 },
    })),
    graph_id: "8f2a1c40-6b3e-4d19-9a77-0c51e2d4b8a1",
    map_id: "3e91b7d2-5a44-4c08-b6f1-9d2e7a05c3fb",
    next_node_id: n,
    ...extra,
  };
}

describe("the fixtures", () => {
  it("site A imports with its islands and no header as warnings", () => {
    const a = ok(checkPoseGraph(file("site-a/graph.json")));
    expect(a.rows.nodes).toHaveLength(126);
    expect(a.rows.edges).toHaveLength(151);
    expect(codes(a)).toEqual(expect.arrayContaining(["identity_missing", "graph_islands"]));
    const islands = a.warnings.find((w) => w.code === "graph_islands");
    expect(islands?.detail).toContain("5 connected parts");
    expect(islands?.nodes).toHaveLength(4);
    expect(validateRouteRows(a.rows)).toBe(true);
    expect(validateWarnings(a.warnings)).toBe(true);
  });

  it("site C imports; its rows keep ids, names, poses and neighbour order", () => {
    const c = ok(checkPoseGraph(file("site-c/graph.json")));
    expect(c.rows.nodes).toHaveLength(38);
    expect(c.rows.edges).toHaveLength(48);
    const source = JSON.parse(readFileSync(FIXTURES + "site-c/graph.json", "utf8")) as PoseGraph;
    for (const [i, node] of source.graph.entries()) {
      const row = c.rows.nodes[i];
      expect(row?.node_id).toBe(node.id);
      expect(row?.neighbors).toEqual(node.neighbors);
      expect(row?.x).toBe(node.pose.x);
      expect(row?.q_z).toBe(node.pose.q_z);
    }
    expect(c.rows.edges.every((e) => e.node_a < e.node_b && e.length_m >= 0)).toBe(true);
    expect(c.header).toEqual({
      graph_id: null,
      graph_name: null,
      map_id: null,
      map_name: null,
      next_node_id: null,
    });
    expect(c.graph).not.toHaveProperty("next_node_id"); // the July samples predate the header
  });

  it("site C with a header reads the identity and edge_settings", () => {
    const h = ok(checkPoseGraph(file("site-c-header/graph.json")));
    expect(codes(h)).not.toContain("identity_missing");
    expect(h.header.graph_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.header.map_name).toBe("site-c");
    const settings = h.graph.edge_settings as { nodes: [number, number] }[];
    const [blind, slow] = settings.map((s) => s.nodes);
    const edge = (n: [number, number] | undefined) =>
      h.rows.edges.find(
        (e) => e.node_a === Math.min(...(n ?? [])) && e.node_b === Math.max(...(n ?? [])),
      );
    expect(edge(blind)).toMatchObject({ blind: true, speed: null });
    expect(edge(slow)).toMatchObject({ blind: false, speed: 0.3 });
    expect(h.rows.edges.filter((e) => e.blind || e.speed !== null)).toHaveLength(2);
  });
});

describe("refusals (what the platform can't represent)", () => {
  it("refuses a file that isn't UTF-8 JSON, or isn't a pose graph", () => {
    const notJson = checkPoseGraph(new TextEncoder().encode("{"));
    expect(notJson).toEqual({
      ok: false,
      refusals: [expect.objectContaining({ code: "graph_invalid" })],
    });
    const noGraph = checkPoseGraph(bytes({ poses: [] }));
    expect(noGraph.ok).toBe(false);
    const badId = checkPoseGraph(
      bytes({ graph: [{ id: -1, neighbors: [], pose: line(1).graph[0]?.pose }] }),
    );
    expect(badId).toMatchObject({ ok: false, refusals: [{ code: "graph_invalid" }] });
  });

  it("refuses duplicate node ids (the robot would keep only the last)", () => {
    const g = line(3);
    g.graph.push({ ...structuredClone(g.graph[2]!), neighbors: [1] });
    g.graph[1]!.neighbors.push(2);
    const r = checkPoseGraph(bytes(g));
    expect(r).toMatchObject({ ok: false, refusals: [{ code: "duplicate_node_id", nodes: [2] }] });
  });

  it("refuses dangling, one-sided and self neighbours, naming the nodes", () => {
    const g = line(3);
    g.graph[0]!.neighbors.push(9); // dangling
    g.graph[2]!.neighbors.push(0); // one-sided: 0 doesn't list 2
    g.graph[1]!.neighbors.push(1); // self
    const r = checkPoseGraph(bytes(g));
    if (r.ok) throw new Error("accepted");
    expect(r.refusals.map((x) => [x.code, x.nodes])).toEqual([
      ["bad_neighbour", [0]],
      ["bad_neighbour", [2]],
      ["bad_neighbour", [1]],
    ]);
  });

  it("refuses a file over 4 MiB", () => {
    const r = checkPoseGraph(new Uint8Array(MAX_GRAPH_FILE_BYTES + 1));
    expect(r).toMatchObject({ ok: false, refusals: [{ code: "graph_too_large" }] });
  });

  it("accepts 10,000 nodes and refuses one more", () => {
    expect(checkPoseGraph(bytes(line(MAX_GRAPH_NODES))).ok).toBe(true);
    const r = checkPoseGraph(bytes(line(MAX_GRAPH_NODES + 1)));
    expect(r).toMatchObject({ ok: false, refusals: [{ code: "graph_too_large" }] });
  });

  it("accepts 50,000 edges and refuses one more", () => {
    // 317 nodes fully connected have 50,086 edges; drop the surplus from the last nodes.
    const dense = (edges: number): PoseGraph => {
      const n = 317;
      const neighbours: number[][] = Array.from({ length: n }, () => []);
      let count = 0;
      for (let a = 0; a < n && count < edges; a++) {
        for (let b = a + 1; b < n && count < edges; b++) {
          neighbours[a]!.push(b);
          neighbours[b]!.push(a);
          count++;
        }
      }
      const g = line(n);
      g.graph.forEach((node, i) => (node.neighbors = neighbours[i]!));
      return g;
    };
    expect(checkPoseGraph(bytes(dense(MAX_GRAPH_EDGES))).ok).toBe(true);
    const r = checkPoseGraph(bytes(dense(MAX_GRAPH_EDGES + 1)));
    expect(r).toMatchObject({ ok: false, refusals: [{ code: "graph_too_large" }] });
  });
});

describe("edge_settings, read as the robot's parseEdgeSettings reads them", () => {
  const effective = (settings: unknown[]) => {
    const r = ok(checkPoseGraph(bytes(line(4, { edge_settings: settings }))));
    return { edges: r.rows.edges.map((e) => [e.node_a, e.node_b, e.blind, e.speed]), r };
  };

  it("clamps an out-of-range speed and keeps it", () => {
    const { edges, r } = effective([
      { nodes: [0, 1], speed: 2 },
      { nodes: [1, 2], speed: 0.01 },
    ]);
    expect(edges).toEqual([
      [0, 1, false, 1],
      [1, 2, false, 0.1],
      [2, 3, false, null],
    ]);
    expect(codes(r)).toContain("edge_settings_ignored");
  });

  it("treats a non-boolean blind as false and drops a non-number speed", () => {
    const { edges } = effective([
      { nodes: [0, 1], blind: "yes", speed: 0.5 },
      { nodes: [1, 2], blind: true, speed: "fast" },
    ]);
    expect(edges.slice(0, 2)).toEqual([
      [0, 1, false, 0.5],
      [1, 2, true, null],
    ]);
  });

  it("drops a null speed, and says so", () => {
    const { edges, r } = effective([{ nodes: [0, 1], blind: true, speed: null }]);
    expect(edges[0]).toEqual([0, 1, true, null]);
    expect(r.warnings.find((w) => w.code === "edge_settings_ignored")?.detail).toContain(
      '"speed" is not a number',
    );
  });

  it("drops an entry with no effect, which doesn't count as the first", () => {
    const { edges, r } = effective([
      { nodes: [0, 1] },
      { nodes: [1, 0], blind: true },
      { nodes: [0, 1], speed: 0.2 },
    ]);
    expect(edges[0]).toEqual([0, 1, true, null]);
    expect(r.warnings.find((w) => w.code === "edge_settings_ignored")?.detail).toContain(
      "no effect",
    );
  });

  it("ignores unknown nodes, unconnected nodes, a self-edge and bad entries, without refusing", () => {
    const { edges, r } = effective([
      { nodes: [0, 9], blind: true },
      { nodes: [0, 2], blind: true },
      { nodes: [1, 1], blind: true },
      "not an object",
      { nodes: [0], blind: true },
    ]);
    expect(edges.every(([, , blind]) => blind === false)).toBe(true);
    expect(r.warnings.find((w) => w.code === "edge_settings_ignored")?.detail).toContain(
      "not connected",
    );
  });
});

describe("warnings", () => {
  it("warns about a stale next_node_id, an invalid id, duplicate names and a tilted node", () => {
    const g = line(3, { next_node_id: 1, graph_id: "route_a" });
    g.graph[0]!.name = "pump";
    g.graph[2]!.name = "pump";
    g.graph[1]!.pose = { ...g.graph[1]!.pose, q_w: 0.7071, q_x: 0.7071 }; // 90° roll
    const r = ok(checkPoseGraph(bytes(g)));
    expect(codes(r)).toEqual(
      expect.arrayContaining([
        "next_node_id_stale",
        "identity_invalid",
        "duplicate_names",
        "tilted_nodes",
      ]),
    );
    expect(r.header.graph_id).toBeNull();
    expect(r.warnings.find((w) => w.code === "next_node_id_stale")?.detail).toContain("use 3");
    expect(validateWarnings(r.warnings)).toBe(true);
  });

  it("warns about header values the robot tolerates, and stores them as unknown", () => {
    const g = line(3, { graph_name: 7, map_name: ["x"], next_node_id: 2.5 });
    const r = ok(checkPoseGraph(bytes(g)));
    expect(r.warnings.filter((w) => w.code === "identity_invalid")).toHaveLength(3);
    expect(r.header).toMatchObject({ graph_name: null, map_name: null, next_node_id: null });
    const negative = ok(checkPoseGraph(bytes(line(2, { next_node_id: -1 }))));
    expect(codes(negative)).toEqual(["identity_invalid"]);
    const text = ok(checkPoseGraph(bytes(line(2, { next_node_id: "3" }))));
    expect(text.header.next_node_id).toBeNull();
  });

  it("lists unknown top-level keys, which stay in the stored file", () => {
    const r = ok(checkPoseGraph(bytes(line(2, { path: "/home/unitree/poses/x.json" }))));
    expect(r.warnings).toEqual([expect.objectContaining({ code: "unknown_keys" })]);
  });

  it("a complete, connected graph with a header has no warnings", () => {
    expect(ok(checkPoseGraph(bytes(line(5)))).warnings).toEqual([]);
  });
});

describe("readPcdHeader", () => {
  it("reads the fixtures' headers, and the size they promise is the file size", () => {
    for (const site of ["site-a", "site-c"]) {
      const r = readPcdHeader(file(`${site}/cloud.pcd`).subarray(0, 4096));
      if (!r.ok) throw new Error(r.reason);
      expect(expectedPcdSize(r.header)).toBe(statSync(FIXTURES + `${site}/cloud.pcd`).size);
    }
  });

  it("refuses ASCII, compressed and other field layouts, and a POINTS mismatch", () => {
    const header = (over: Record<string, string>) => {
      const f: Record<string, string> = {
        VERSION: "0.7",
        FIELDS: "x y z",
        SIZE: "4 4 4",
        TYPE: "F F F",
        COUNT: "1 1 1",
        WIDTH: "10",
        HEIGHT: "1",
        VIEWPOINT: "0 0 0 1 0 0 0",
        POINTS: "10",
        DATA: "binary",
        ...over,
      };
      return new TextEncoder().encode(
        Object.entries(f)
          .map(([k, v]) => `${k} ${v}\n`)
          .join(""),
      );
    };
    expect(readPcdHeader(header({})).ok).toBe(true);
    expect(readPcdHeader(header({ DATA: "ascii" })).ok).toBe(false);
    expect(readPcdHeader(header({ DATA: "binary_compressed" })).ok).toBe(false);
    expect(readPcdHeader(header({ FIELDS: "x y z intensity" })).ok).toBe(false);
    expect(readPcdHeader(header({ POINTS: "11" })).ok).toBe(false);
  });
});

describe("F-15a: the stamp and the unknown keys (plan item 8)", () => {
  const stamp = {
    map_id: "3E91B7D2-5A44-4C08-B6F1-9D2E7A05C3FB",
    version_id: "5c0a9e21-7d13-4f6b-8a92-1b3c4d5e6f70",
  };

  it("returns a valid stamp, lower-cased, and never lists it as unknown", () => {
    const r = ok(checkPoseGraph(bytes({ ...line(3), humanagi: stamp })));
    expect(r.stamp).toEqual({
      map_id: "3e91b7d2-5a44-4c08-b6f1-9d2e7a05c3fb",
      version_id: "5c0a9e21-7d13-4f6b-8a92-1b3c4d5e6f70",
    });
    expect(r.extraKeys).toEqual([]);
    expect(codes(r)).not.toContain("unknown_keys");
  });

  it("ignores a stamp that isn't one, with a warning", () => {
    const r = ok(checkPoseGraph(bytes({ ...line(3), humanagi: { map_id: "x" } })));
    expect(r.stamp).toBeNull();
    expect(codes(r)).toContain("identity_invalid");
  });

  it("returns the unknown keys with their values, in file order", () => {
    const r = ok(
      checkPoseGraph(bytes({ zeta: 1, ...line(2), alpha: { nested: [1, 2] }, mid: "m" })),
    );
    expect(r.extraKeys).toEqual([
      ["zeta", 1],
      ["alpha", { nested: [1, 2] }],
      ["mid", "m"],
    ]);
    expect(r.stamp).toBeNull();
  });
});
