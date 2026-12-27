/**
 * Route planning (F-16): the v1 contract's schemas and types, and the engine
 * version shared with the worker (`engine-version.json`; the worker's twin is
 * `humanagi_worker/routes/engine_version.py`).
 */
import engineVersion from "./engine-version.json" with { type: "json" };
import type { CAVEATS } from "./schema.js";

export * from "./schema.js";
export {
  validateRouteLeg,
  validateRoutePlanRequest,
  validateRoutePlanResult,
} from "./validators.gen.js";

/** Tables built by a lower engine version are stale (F-16 TP §3). */
export const ENGINE_VERSION: number = engineVersion.engineVersion;

/** A caveat every leg and plan result carries (TP §6). */
export type Caveat = (typeof CAVEATS)[number];

export type PlanState = "pending" | "ok" | "ok_with_warnings" | "infeasible" | "failed";

export interface RoutePlanRequest {
  mapVersion: number;
  robotModel: string;
  stops: { poiId: string }[];
  start?: { nodeId: number };
  end?: { nodeId: number };
  order: { kind: "free" | "fixed" | "partial"; pairs?: [string, string][] };
  planningSpace?: "graph";
}

export interface RouteHop {
  a: number;
  b: number;
  lengthM: number;
  speedMps: number;
  speedSource: "edge_setting" | "assumed";
  blind: boolean;
  timeS: number;
}

export interface RouteWarning {
  code: "blind_edges" | "one_way_guidance" | "order_pair_released";
  objects: Record<string, unknown>;
  message: string;
}

export interface RouteLeg {
  nodes: number[];
  anchors: number[];
  hops: RouteHop[];
  lengthM: number;
  timeS: number;
  anchorCount: number;
  warnings: RouteWarning[];
  reason?: "unreachable";
  caveats: Caveat[];
}
