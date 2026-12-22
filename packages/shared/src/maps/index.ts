/**
 * The legacy pose graph as F-13 imports it (docs/designs/F-13-map-upload.md
 * §3, §4): the graph checks that refuse an import or warn about it, and the
 * normalised route rows `api` stores on the import. Server-only: it compiles
 * JSON Schemas with ajv, which the console's content security policy forbids
 * (the console imports `./maps/pcd-header` only). Pure: no I/O.
 *
 * The rules follow the robot's own loader where its behaviour is defined
 * (`graph_loader.cpp`, `graph_identity.hpp`, `edge_settings.hpp` in
 * Human-AGI/go2w_edge_navigation at 75c45ca): what the robot tolerates is a
 * warning; only what the platform can't represent is refused.
 */
import { Ajv2020 } from "ajv/dist/2020.js";
import poseGraphSchema from "./pose-graph.schema.json" with { type: "json" };
import routeRowsSchema from "./route-rows.schema.json" with { type: "json" };
import warningsSchema from "./warnings.schema.json" with { type: "json" };

/** The decoded graph file's size limit (F-13 design §2, ADR-0048). */
export const MAX_GRAPH_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_GRAPH_NODES = 10_000;
export const MAX_GRAPH_EDGES = 50_000;
/** The robot's edge speed limits, m/s (edge_settings.hpp EDGE_SPEED_MIN, EDGE_SPEED_MAX). */
export const EDGE_SPEED_MIN = 0.1;
export const EDGE_SPEED_MAX = 1.0;
/** A node tilted more than this from upright is warned about. */
export const TILT_WARNING_DEG = 30;

/** Keys the platform reads; any other top-level key is kept and listed as unknown. */
const KNOWN_TOP_LEVEL = new Set([
  "graph",
  "graph_id",
  "graph_name",
  "map_id",
  "map_name",
  "next_node_id",
  "edge_settings",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RefusalCode =
  "graph_invalid" | "duplicate_node_id" | "bad_neighbour" | "graph_too_large";
export type WarningCode =
  | "graph_islands"
  | "duplicate_names"
  | "identity_missing"
  | "identity_invalid"
  | "next_node_id_stale"
  | "edge_settings_ignored"
  | "unknown_keys"
  | "tilted_nodes"
  | "sensor_height_differs";

export interface Finding<C extends string> {
  code: C;
  detail: string;
  nodes?: number[];
}
export type Refusal = Finding<RefusalCode>;
export type MapWarning = Finding<WarningCode>;

export interface PoseGraphNode {
  id: number;
  name?: string;
  neighbors: number[];
  pose: { x: number; y: number; z: number; q_w: number; q_x: number; q_y: number; q_z: number };
}
export interface PoseGraph {
  graph: PoseGraphNode[];
  graph_id?: unknown;
  graph_name?: unknown;
  map_id?: unknown;
  map_name?: unknown;
  next_node_id?: unknown;
  edge_settings?: unknown;
  [key: string]: unknown;
}

/** The identity header as the platform stores it (`map_versions.graph_header`, `maps.robot_*`). */
export interface GraphHeader {
  graph_id: string | null;
  graph_name: string | null;
  map_id: string | null;
  map_name: string | null;
  next_node_id: number | null;
}

export interface RouteNodeRow {
  node_id: number;
  name: string | null;
  x: number;
  y: number;
  z: number;
  q_w: number;
  q_x: number;
  q_y: number;
  q_z: number;
  neighbors: number[];
}
export interface RouteEdgeRow {
  node_a: number;
  node_b: number;
  length_m: number;
  blind: boolean;
  speed: number | null;
}
export interface RouteRows {
  nodes: RouteNodeRow[];
  edges: RouteEdgeRow[];
}

export type GraphCheck =
  | { ok: true; graph: PoseGraph; header: GraphHeader; rows: RouteRows; warnings: MapWarning[] }
  | { ok: false; refusals: Refusal[] };

const ajv = new Ajv2020({ allErrors: false, strict: false, allowUnionTypes: true });
const validatePoseGraph = ajv.compile<PoseGraph>(poseGraphSchema);
/** For tests and the worker's own check of stored rows. */
export const validateRouteRows = ajv.compile<RouteRows>(routeRowsSchema);
export const validateWarnings = ajv.compile<MapWarning[]>(warningsSchema);

function edgeKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/**
 * The graph checks of §3 on a graph file's bytes: refusals (nothing is
 * stored), or the parsed graph, its header, its route rows and its warnings.
 */
export function checkPoseGraph(bytes: Uint8Array): GraphCheck {
  if (bytes.byteLength > MAX_GRAPH_FILE_BYTES) {
    return refuse("graph_too_large", `the graph file is over ${MAX_GRAPH_FILE_BYTES} bytes`);
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return refuse("graph_invalid", "the graph file is not valid UTF-8 JSON");
  }
  if (!validatePoseGraph(json)) {
    const e = validatePoseGraph.errors?.[0];
    return refuse("graph_invalid", `${e?.instancePath || "/"} ${e?.message ?? "is invalid"}`);
  }
  const graph = json;
  for (const [i, node] of graph.graph.entries()) {
    const values = Object.values(node.pose);
    if (!values.every((v) => typeof v !== "number" || Number.isFinite(v))) {
      return refuse("graph_invalid", `/graph/${i}/pose has a value that is not finite`, [node.id]);
    }
  }
  if (graph.graph.length > MAX_GRAPH_NODES) {
    return refuse("graph_too_large", `more than ${MAX_GRAPH_NODES} nodes`);
  }

  const refusals: Refusal[] = [];
  const byId = new Map<number, PoseGraphNode>();
  const duplicates = new Set<number>();
  for (const node of graph.graph) {
    if (byId.has(node.id)) duplicates.add(node.id);
    else byId.set(node.id, node);
  }
  if (duplicates.size > 0) {
    refusals.push({
      code: "duplicate_node_id",
      detail: "node ids must be unique (the robot would keep only the last node with each id)",
      nodes: [...duplicates].sort((a, b) => a - b),
    });
  }
  const dangling = new Set<number>();
  const oneSided = new Set<number>();
  const selfLinked = new Set<number>();
  const edges = new Set<string>();
  for (const node of graph.graph) {
    for (const other of node.neighbors) {
      if (other === node.id) selfLinked.add(node.id);
      else if (!byId.has(other)) dangling.add(node.id);
      else if (!byId.get(other)?.neighbors.includes(node.id)) oneSided.add(node.id);
      else edges.add(edgeKey(node.id, other));
    }
  }
  const neighbourProblems: [Set<number>, string][] = [
    [dangling, "lists a neighbour that is not in the graph"],
    [oneSided, "lists a neighbour that doesn't list it back"],
    [selfLinked, "lists itself as a neighbour"],
  ];
  for (const [nodes, what] of neighbourProblems) {
    if (nodes.size > 0) {
      refusals.push({
        code: "bad_neighbour",
        detail: `a node ${what} (the route graph is undirected)`,
        nodes: [...nodes].sort((a, b) => a - b),
      });
    }
  }
  if (edges.size > MAX_GRAPH_EDGES) {
    refusals.push({ code: "graph_too_large", detail: `more than ${MAX_GRAPH_EDGES} edges` });
  }
  if (refusals.length > 0) return { ok: false, refusals };

  const warnings: MapWarning[] = [];
  const header = readHeader(graph, warnings);
  const { rows, ignored } = routeRowsOf(graph, byId);
  if (ignored.length > 0) {
    warnings.push({
      code: "edge_settings_ignored",
      detail: `the robot ignores or changes these edge_settings entries: ${ignored.join("; ")}`,
    });
  }
  warnings.push(...structureWarnings(graph, byId));
  return { ok: true, graph, header, rows, warnings };
}

function refuse(code: RefusalCode, detail: string, nodes?: number[]): GraphCheck {
  return { ok: false, refusals: [{ code, detail, ...(nodes ? { nodes } : {}) }] };
}

function readHeader(graph: PoseGraph, warnings: MapWarning[]): GraphHeader {
  const id = (key: "graph_id" | "map_id"): string | null => {
    const value = graph[key];
    if (value === undefined) return null;
    if (typeof value === "string" && UUID.test(value)) return value.toLowerCase();
    warnings.push({
      code: "identity_invalid",
      detail: `${key} is not a UUID; it is stored as unknown`,
    });
    return null;
  };
  const name = (key: "graph_name" | "map_name"): string | null => {
    const value = graph[key];
    if (value === undefined) return null;
    if (typeof value === "string") return value;
    warnings.push({
      code: "identity_invalid",
      detail: `${key} is not text; it is stored as unknown`,
    });
    return null;
  };
  const nextNodeId = (): number | null => {
    const value = graph.next_node_id;
    if (value === undefined) return null;
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
    warnings.push({
      code: "identity_invalid",
      detail:
        "next_node_id is not a whole number of 0 or more; it is stored as unknown, and the robot will use the highest id + 1",
    });
    return null;
  };
  const header: GraphHeader = {
    graph_id: id("graph_id"),
    graph_name: name("graph_name"),
    map_id: id("map_id"),
    map_name: name("map_name"),
    next_node_id: nextNodeId(),
  };
  if (
    graph.graph_id === undefined ||
    graph.map_id === undefined ||
    graph.next_node_id === undefined
  ) {
    warnings.push({
      code: "identity_missing",
      detail:
        "no identity header (graph_id, map_id or next_node_id): the platform can't check that this graph belongs to this map; it relies on the point cloud's hash",
    });
  }
  const highest = Math.max(...graph.graph.map((n) => n.id), -1);
  if (header.next_node_id !== null && header.next_node_id <= highest) {
    warnings.push({
      code: "next_node_id_stale",
      detail: `next_node_id ${header.next_node_id} is not above the highest node id ${highest}; the robot will use ${highest + 1}`,
    });
  }
  const unknown = Object.keys(graph).filter((k) => !KNOWN_TOP_LEVEL.has(k));
  if (unknown.length > 0) {
    warnings.push({
      code: "unknown_keys",
      detail: `kept in the stored file, not read by the platform: ${unknown.join(", ")}`,
    });
  }
  return header;
}

/**
 * The route rows, with `blind` and `speed` read exactly as the robot's
 * `parseEdgeSettings` reads them: an entry is ignored unless it is an object
 * whose `nodes` are two different integer ids of connected nodes (either node
 * listing the other), and the first entry with an effect wins per edge; a
 * non-boolean `blind` counts as false; a non-number `speed` is dropped; an
 * out-of-range `speed` is clamped and kept; an entry left with no effect is
 * dropped and doesn't count as first. (JSON.parse can't tell `1` from `1.0`,
 * which the robot treats as a non-integer id; both count as integers here.)
 */
function routeRowsOf(
  graph: PoseGraph,
  byId: Map<number, PoseGraphNode>,
): { rows: RouteRows; ignored: string[] } {
  const settings = new Map<string, { blind: boolean; speed: number | null }>();
  const ignored: string[] = [];
  const raw = graph.edge_settings;
  if (raw !== undefined && !Array.isArray(raw)) ignored.push("edge_settings is not a list");
  for (const [i, entry] of (Array.isArray(raw) ? raw : []).entries()) {
    const label = `entry ${i}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      ignored.push(`${label} is not an object`);
      continue;
    }
    const e = entry as Record<string, unknown>;
    const nodes = e.nodes;
    if (
      !Array.isArray(nodes) ||
      nodes.length !== 2 ||
      !Number.isInteger(nodes[0]) ||
      !Number.isInteger(nodes[1])
    ) {
      ignored.push(`${label}: "nodes" must be two node ids`);
      continue;
    }
    const [a, b] = nodes as [number, number];
    if (a === b) {
      ignored.push(`${label}: an edge needs two different nodes`);
      continue;
    }
    const na = byId.get(a);
    const nb = byId.get(b);
    if (!na || !nb) {
      ignored.push(`${label}: node ${na ? b : a} is not in the graph`);
      continue;
    }
    if (!na.neighbors.includes(b) && !nb.neighbors.includes(a)) {
      ignored.push(`${label}: the nodes are not connected`);
      continue;
    }
    const key = edgeKey(a, b);
    if (settings.has(key)) {
      ignored.push(`${label}: duplicate, the first entry for this edge wins`);
      continue;
    }
    let blind = false;
    if ("blind" in e) {
      if (typeof e.blind === "boolean") blind = e.blind;
      else ignored.push(`${label}: "blind" is not true/false; treated as false`);
    }
    let speed: number | null = null;
    if ("speed" in e) {
      if (typeof e.speed === "number" && Number.isFinite(e.speed)) {
        const clamped = Math.min(Math.max(e.speed, EDGE_SPEED_MIN), EDGE_SPEED_MAX);
        if (clamped !== e.speed) {
          ignored.push(`${label}: speed ${e.speed} m/s clamped to ${clamped}`);
        }
        speed = clamped;
      } else {
        ignored.push(`${label}: "speed" is not a number; default speed used`);
      }
    }
    if (blind || speed !== null) settings.set(key, { blind, speed });
    else ignored.push(`${label}: no effect (not blind, no speed); dropped`);
  }

  const nodes: RouteNodeRow[] = graph.graph.map((n) => ({
    node_id: n.id,
    name: n.name === undefined || n.name === "" ? null : n.name,
    x: n.pose.x,
    y: n.pose.y,
    z: n.pose.z,
    q_w: n.pose.q_w,
    q_x: n.pose.q_x,
    q_y: n.pose.q_y,
    q_z: n.pose.q_z,
    neighbors: [...n.neighbors],
  }));
  const edges: RouteEdgeRow[] = [];
  const seen = new Set<string>();
  for (const n of graph.graph) {
    for (const other of n.neighbors) {
      const key = edgeKey(n.id, other);
      if (seen.has(key)) continue;
      seen.add(key);
      const m = byId.get(other);
      if (!m) continue;
      const s = settings.get(key);
      edges.push({
        node_a: Math.min(n.id, other),
        node_b: Math.max(n.id, other),
        length_m: Math.hypot(m.pose.x - n.pose.x, m.pose.y - n.pose.y, m.pose.z - n.pose.z),
        blind: s?.blind ?? false,
        speed: s?.speed ?? null,
      });
    }
  }
  return { rows: { nodes, edges }, ignored };
}

function structureWarnings(graph: PoseGraph, byId: Map<number, PoseGraphNode>): MapWarning[] {
  const warnings: MapWarning[] = [];
  // Connected parts (graph islands).
  const part = new Map<number, number>();
  const sizes: number[] = [];
  for (const start of byId.keys()) {
    if (part.has(start)) continue;
    const index = sizes.length;
    let size = 0;
    const stack = [start];
    part.set(start, index);
    while (stack.length > 0) {
      const id = stack.pop() as number;
      size += 1;
      for (const other of byId.get(id)?.neighbors ?? []) {
        if (!part.has(other)) {
          part.set(other, index);
          stack.push(other);
        }
      }
    }
    sizes.push(size);
  }
  if (sizes.length > 1) {
    const largest = sizes.indexOf(Math.max(...sizes));
    const outside = [...part.entries()].filter(([, p]) => p !== largest).map(([id]) => id);
    warnings.push({
      code: "graph_islands",
      detail: `the graph has ${sizes.length} connected parts (sizes ${[...sizes].sort((a, b) => b - a).join(", ")}); the nodes listed are outside the largest`,
      nodes: outside.sort((a, b) => a - b),
    });
  }
  // Duplicate names.
  const named = new Map<string, number[]>();
  for (const n of graph.graph) {
    if (n.name) named.set(n.name, [...(named.get(n.name) ?? []), n.id]);
  }
  const repeated = [...named.entries()].filter(([, ids]) => ids.length > 1);
  if (repeated.length > 0) {
    warnings.push({
      code: "duplicate_names",
      detail: `names used more than once: ${repeated.map(([name]) => name).join(", ")}`,
      nodes: repeated.flatMap(([, ids]) => ids).sort((a, b) => a - b),
    });
  }
  // Tilt from upright: cos(tilt) = 1 - 2(qx² + qy²) for a unit quaternion.
  const limit = Math.cos((TILT_WARNING_DEG * Math.PI) / 180);
  const tilted = graph.graph
    .filter((n) => {
      const { q_w, q_x, q_y, q_z } = n.pose;
      const norm = q_w * q_w + q_x * q_x + q_y * q_y + q_z * q_z || 1;
      return 1 - (2 * (q_x * q_x + q_y * q_y)) / norm < limit;
    })
    .map((n) => n.id);
  if (tilted.length > 0) {
    warnings.push({
      code: "tilted_nodes",
      detail: `nodes tilted more than ${TILT_WARNING_DEG}° from upright`,
      nodes: tilted,
    });
  }
  return warnings;
}
