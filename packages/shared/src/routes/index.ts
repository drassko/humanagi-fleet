/**
 * Route planning (F-16): the v1 contract's schemas and types, and the engine
 * version shared with the worker (`engine-version.json`; the worker's twin is
 * `humanagi_worker/routes/engine_version.py`).
 */
import engineVersion from "./engine-version.json" with { type: "json" };
import type { CAVEATS, ROUTE_FINDING_RULES, VALIDITY_REASONS, VALIDITY_STATES } from "./schema.js";

export * from "./schema.js";
export * from "./via.js";
export * from "./intent.js";
export {
  validateRouteDraft,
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
  /** F-17b: `locked` keeps the stop right after the row before it; `via`: the leg into it. */
  stops: { poiId: string; locked?: boolean; via?: number[] }[];
  start?: { nodeId: number };
  end?: { nodeId: number; locked?: boolean; via?: number[] };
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

/** F-17a: one stored leg (TP §2). */
export interface StoredLeg {
  from: number;
  to: number;
  nodes: number[];
  anchors: number[];
  hops: RouteHop[];
  lengthM: number;
  timeS: number;
}

/** F-17a: the route draft's working document (TP §2). */
export interface RouteDraftDocument {
  robotModel: string | null;
  startNode: number | null;
  endNode: number | null;
  /** F-17b TP §2: `locked` and `via` are the leg into the stop. */
  stops: { poiId: string; locked?: boolean; via?: number[] }[];
  endLocked?: boolean;
  endVia?: number[];
  /** The Map the via-points were chosen on (F-17b TP §2). */
  viaMapId?: string | null;
  plan: { planId: string; result: Record<string, unknown> } | null;
  legs: { versionNumber: number | null; items: StoredLeg[] };
}

export type ValidityState = (typeof VALIDITY_STATES)[number];
export type ValidityReasonCode = (typeof VALIDITY_REASONS)[number];
export type RouteFindingRule = (typeof ROUTE_FINDING_RULES)[number];

export interface ValidityReason {
  code: ValidityReasonCode;
  leg?: number;
  node?: number;
  a?: number;
  b?: number;
  poiId?: string;
  nodeBefore?: number;
  nodeAfter?: number;
}

export interface SpeedChangedNote {
  code: "speed_changed";
  hops: { leg: number; a: number; b: number; speedBefore: number; speedAfter: number }[];
  timeBefore: number;
  timeAfter: number;
}

/** F-17a: a validity answer (TP §3). */
export interface RouteValidity {
  state: ValidityState;
  mapVersion: number | null;
  engineVersion: number;
  reasons: ValidityReason[];
  notes: SpeedChangedNote[];
  timeS: number | null;
  checkedAt: string | null;
  detail?: string;
}

/** F-17a: a publish or findings rule's result (TP §5). */
export interface RouteFinding {
  rule: RouteFindingRule;
  severity: "blocks" | "warning";
  message: string;
  poiId?: string;
  node?: number;
}

/** The empty draft document of a new route (TP §4). */
export function emptyRouteDraft(): RouteDraftDocument {
  return {
    robotModel: null,
    startNode: null,
    endNode: null,
    stops: [],
    endLocked: false,
    endVia: [],
    viaMapId: null,
    plan: null,
    legs: { versionNumber: null, items: [] },
  };
}
