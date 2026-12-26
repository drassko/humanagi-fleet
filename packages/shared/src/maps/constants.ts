/**
 * The legacy pose graph's limits and types (F-13 design §3, §4), without the
 * ajv-compiled checks of `./index.ts`: safe for the console, whose content
 * security policy forbids ajv's generated code (F-15a plan item 8). `index.ts`
 * re-exports everything here.
 */

/** The decoded graph file's size limit (F-13 design §2, ADR-0048). */
export const MAX_GRAPH_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_GRAPH_NODES = 10_000;
export const MAX_GRAPH_EDGES = 50_000;
/** The robot's edge speed limits, m/s (edge_settings.hpp EDGE_SPEED_MIN, EDGE_SPEED_MAX). */
export const EDGE_SPEED_MIN = 0.1;
export const EDGE_SPEED_MAX = 1.0;
/** A node tilted more than this from upright is warned about. */
export const TILT_WARNING_DEG = 30;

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
  humanagi?: unknown;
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

/**
 * The platform's stamp in a generated graph file (F-15a design §7, F15a-D10):
 * the Map and version it was generated from. Robots keep it, as they keep
 * every unknown key.
 */
export interface GraphStamp {
  map_id: string;
  version_id: string;
}

/** A file's unknown top-level keys, in file order (F15a-D18): `[key, value]` pairs. */
export type ExtraKeys = [string, unknown][];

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
