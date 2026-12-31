// The generated graph file (F-15a design §7; plan item 18) on the real reduced
// graphs of sites A and C (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import { checkPoseGraph } from "../index.js";
import { compileEdgeSettings } from "./compile.js";
import { toRows } from "./document.js";
import { canonicalHash, generateGraphFile } from "./generate.js";
import { siteDocument, siteWithLayers, graphBytes, type Site } from "./test-support.js";

const VERSION = "5c0a9e21-7d13-4f6b-8a92-1b3c4d5e6f70";
const MAP = "3e91b7d2-5a44-4c08-b6f1-9d2e7a05c3fb";
const decode = (b: Uint8Array) =>
  JSON.parse(new TextDecoder().decode(b)) as Record<string, unknown>;

function keysSortedEverywhere(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(keysSortedEverywhere);
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    return (
      keys.every((k, i) => i === 0 || (keys[i - 1] as string) < k) &&
      Object.values(value).every(keysSortedEverywhere)
    );
  }
  return true;
}

describe.each(["site-a", "site-c"] as Site[])("generateGraphFile on %s", (site) => {
  const doc = siteDocument(site);
  const bytes = generateGraphFile(doc, {
    versionId: VERSION,
    mapId: MAP,
    nextNodeId: 5000,
    edgeSettings: [],
  });

  it("has the imported file's meaning: nodes, edges, edge settings, identity and unknown keys", () => {
    const original = checkPoseGraph(graphBytes(site));
    const generated = checkPoseGraph(bytes);
    if (!original.ok || !generated.ok) throw new Error("refused");
    const sortNeighbours = (rows: typeof original.rows) => ({
      nodes: rows.nodes.map((n) => ({ ...n, neighbors: [...n.neighbors].sort((a, b) => a - b) })),
      edges: [...rows.edges].sort((e, f) => e.node_a - f.node_a || e.node_b - f.node_b),
    });
    expect(sortNeighbours(generated.rows)).toEqual(sortNeighbours(original.rows));
    expect(generated.extraKeys).toEqual(original.extraKeys);
    expect({ ...generated.header, next_node_id: null }).toEqual({
      ...original.header,
      next_node_id: null,
    });
    expect(generated.header.next_node_id).toBe(5000);
    expect(generated.stamp).toEqual({ map_id: MAP, version_id: VERSION });
  });

  it("passes the import checks with no refusal and no edge_settings_ignored warning", () => {
    const r = checkPoseGraph(bytes);
    if (!r.ok) throw new Error(JSON.stringify(r.refusals));
    expect(r.warnings.map((w) => w.code)).not.toContain("edge_settings_ignored");
  });

  it("writes keys sorted at every level, as the robot's nlohmann::json does, with 4-space indentation", () => {
    const file = decode(bytes);
    expect(keysSortedEverywhere(file)).toBe(true);
    expect(Object.keys(file)).toEqual(["graph", "humanagi", "next_node_id"]);
    expect(new TextDecoder().decode(bytes).split("\n")[1]).toBe('    "graph": [');
  });
});

describe("generateGraphFile details", () => {
  it("leaves out null header fields and an empty edge_settings, and writes the compiled list", async () => {
    const doc = siteWithLayers("site-c");
    const { edgeSettings } = compileEdgeSettings(doc);
    const withSettings = decode(
      generateGraphFile(doc, { versionId: VERSION, mapId: MAP, nextNodeId: 1, edgeSettings }),
    );
    expect(withSettings.edge_settings).toContainEqual({ nodes: [2, 3], speed: 0.3 });
    const named = {
      ...doc,
      header: { ...doc.header, mapName: "Plant 4" },
      extraKeys: [["zz", 1]] as [string, unknown][],
    };
    const file = decode(
      generateGraphFile(named, { versionId: VERSION, mapId: MAP, nextNodeId: 1, edgeSettings: [] }),
    );
    expect(Object.keys(file)).toEqual(["graph", "humanagi", "map_name", "next_node_id", "zz"]);
    expect(checkPoseGraph(new TextEncoder().encode(JSON.stringify(file)))).toMatchObject({
      ok: true,
    });
    void (await canonicalHash(new TextEncoder().encode("{}")));
  });

  it("canonicalHash ignores next_node_id and nothing else", async () => {
    const doc = siteDocument("site-c");
    const opts = { versionId: VERSION, mapId: MAP, edgeSettings: [] };
    const a = await canonicalHash(generateGraphFile(doc, { ...opts, nextNodeId: 1000 }));
    const b = await canonicalHash(generateGraphFile(doc, { ...opts, nextNodeId: 9000 }));
    const c = await canonicalHash(
      generateGraphFile(doc, { ...opts, versionId: MAP, nextNodeId: 1000 }),
    );
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("toRows (Technical Plan §8 step 4)", () => {
  it("gives node_a < node_b, swaps the direction of an edge stored the other way, and the parser's lengths", () => {
    const original = checkPoseGraph(graphBytes("site-a"));
    if (!original.ok) throw new Error("refused");
    const doc = siteDocument("site-a");
    const first = doc.edges[0]!;
    const turned = {
      ...doc,
      edges: [
        { ...first, a: first.b, b: first.a, direction: "a_to_b" as const },
        ...doc.edges.slice(1),
      ],
    };
    const tasks = {
      acoustic: {
        action: "leak_detection",
        params: {},
        effective: {},
        sensorType: { id: "sorama.l642v-plus", version: "1.0" },
      },
    };
    const rows = toRows(turned, [], new Map(turned.pois.map((p) => [p.id, tasks])));
    expect(rows.pois.every((p) => p.tasks === tasks)).toBe(true);
    expect(rows.edges.every((e) => e.node_a < e.node_b)).toBe(true);
    const edge = rows.edges.find((e) => e.node_a === first.a && e.node_b === first.b);
    expect(edge?.direction).toBe("b_to_a");
    for (const e of rows.edges) {
      const o = original.rows.edges.find((x) => x.node_a === e.node_a && x.node_b === e.node_b);
      expect(e.length_m).toBeCloseTo(o?.length_m ?? -1, 9);
    }
    for (const n of rows.nodes) {
      const o = original.rows.nodes.find((x) => x.node_id === n.node_id);
      expect(n.neighbors).toEqual([...(o?.neighbors ?? [])].sort((a, b) => a - b));
    }
  });
});
