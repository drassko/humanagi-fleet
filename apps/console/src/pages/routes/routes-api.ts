/**
 * The route endpoints as the console calls them (F-17a TP §6; plan item 15), and
 * F-16's plan and leg endpoints the planner uses unchanged.
 */
import type {
  RouteDraftDocument,
  RouteFinding,
  RouteLeg,
  RoutePlanRequest,
  RouteValidity,
  StoredLeg,
} from "@humanagi/shared/routes";
import { call } from "../people-api";

export interface RouteVersionView {
  id: string;
  routeId: string;
  number: number;
  mapVersion: number;
  engineVersion: number;
  robotModel: string;
  startNode: number;
  endNode: number;
  stops?: { poiId: string; nodeId: number; locked?: boolean; via?: number[] }[];
  /** F-17b TP §2: the end leg's lock and via-points, and the version's Map. */
  endLocked?: boolean;
  endVia?: number[];
  mapId?: string;
  legs?: StoredLeg[];
  lengthM: number;
  timeS: number;
  planId: string | null;
  note: string | null;
  publishedBy: { personId: string; name: string | null };
  publishedAt: string;
  validity?: RouteValidity;
}

export interface RouteListItem {
  id: string;
  name: string;
  latestVersion: RouteVersionView | null;
  validity: RouteValidity | null;
  holder: { personId: string; name: string | null } | null;
  createdAt: string;
}

export interface RouteView {
  id: string;
  siteId: string;
  name: string;
  latestVersion: number | null;
  versions: RouteVersionView[];
}

export interface RouteDraftView {
  routeId: string;
  revision: number;
  state: "editing" | "closed";
  holder: { personId: string; name: string | null } | null;
  leaseExpiresAt: string | null;
  fencing: number;
  document: RouteDraftDocument;
}

export interface PlanRow {
  id: string;
  state: "pending" | "ok" | "ok_with_warnings" | "infeasible" | "failed";
  /** F-17b: `engine_outdated` when an old worker ignored the locks (TP §6). */
  reason: string | null;
  result: PlanResult | null;
}

/** The parts of an F-16 plan result the planner reads. */
export interface PlanResult {
  version: { number: number; id: string };
  stops: {
    kind: "start" | "poi" | "end";
    poiId: string | null;
    nodeId: number;
    /** F-17b: the intent the engine honoured, echoed (TP §6). */
    locked?: boolean;
    via?: number[];
  }[];
  legs: (RouteLeg & { from: number; to: number })[];
  totals: { lengthM: number; travelTimeS: number };
  dropped: {
    poiId: string | null;
    nodeId: number;
    reason: string;
    message: string;
    /** `chain_dropped`: { cause, node, via } (F-17b TP §5). */
    detail?: Record<string, unknown>;
  }[];
  engine?: { chains?: boolean };
}

/** F-18a §7: one refusal of a dispatch, in the check's order. */
export interface DispatchRefusal {
  code: string;
  detail: string;
  runId?: string;
  nodeId?: number;
  stop?: number;
  poiId?: string;
}

/** F-18a §7: what the dispatch check answers for one robot. */
export interface DispatchCheck {
  refusals: DispatchRefusal[];
  thermalRange: { values: string[]; default: string } | null;
  mapVersion: number | null;
  versionOnRobot: number | null;
}

const base = (siteId: string) => `/v1/sites/${siteId}/routes`;
const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });

export const routesApi = {
  list: (siteId: string) => call<{ items: RouteListItem[] }>(base(siteId)),
  create: (siteId: string, name: string) =>
    call<{ id: string; name: string }>(base(siteId), { method: "POST", ...json({ name }) }),
  route: (siteId: string, routeId: string) => call<RouteView>(`${base(siteId)}/${routeId}`),
  version: (siteId: string, routeId: string, number: number) =>
    call<RouteVersionView>(`${base(siteId)}/${routeId}/versions/${number}`),
  validity: (siteId: string, routeId: string, number: number, mapVersion: number) =>
    call<RouteValidity>(
      `${base(siteId)}/${routeId}/versions/${number}/validity?mapVersion=${mapVersion}`,
    ),
  openDraft: (siteId: string, routeId: string) =>
    call<RouteDraftView>(`${base(siteId)}/${routeId}/draft`, { method: "POST" }),
  saveDraft: (
    siteId: string,
    routeId: string,
    revision: number,
    fencing: number,
    document: RouteDraftDocument,
  ) =>
    call<{ revision: number }>(`${base(siteId)}/${routeId}/draft`, {
      method: "PUT",
      ...json({ revision, fencing, document }),
    }),
  renewLease: (siteId: string, routeId: string, fencing: number) =>
    call<{ leaseExpiresAt: string }>(`${base(siteId)}/${routeId}/draft/lease`, {
      method: "POST",
      ...json({ fencing }),
    }),
  takeOver: (siteId: string, routeId: string) =>
    call<{ fencing: number }>(`${base(siteId)}/${routeId}/draft/takeover`, { method: "POST" }),
  discard: (siteId: string, routeId: string, fencing: number) =>
    call<{ deleted: boolean; draft?: RouteDraftView }>(`${base(siteId)}/${routeId}/draft`, {
      method: "DELETE",
      ...json({ fencing }),
    }),
  findings: (siteId: string, routeId: string) =>
    call<{ mapVersion: number; findings: RouteFinding[] }>(
      `${base(siteId)}/${routeId}/draft/findings`,
    ),
  // F-18a §7: the dispatch check for one robot, and the dispatch itself.
  dispatchCheck: (siteId: string, routeId: string, number: number, robotId: string) =>
    call<DispatchCheck>(
      `${base(siteId)}/${routeId}/versions/${number}/dispatch-check?robotId=${robotId}`,
    ),
  dispatch: (
    siteId: string,
    routeId: string,
    number: number,
    body: { robotId: string; requestId: string; thermalRange?: string },
  ) =>
    call<{ runId: string }>(`${base(siteId)}/${routeId}/versions/${number}/dispatches`, {
      method: "POST",
      ...json(body),
    }),
  publish: (siteId: string, routeId: string, fencing: number, note: string | null) =>
    call<{ number: number }>(`${base(siteId)}/${routeId}/draft/publish`, {
      method: "POST",
      ...json({ fencing, note }),
    }),
  // F-16 (ADR-0058); F-17b: a joined leg through repeated `via` parameters (TP §4).
  leg: (siteId: string, mapVersion: number, from: number, to: number, via: number[] = []) =>
    call<RouteLeg>(
      `/v1/sites/${siteId}/map-versions/${mapVersion}/route-leg?from=${from}&to=${to}${via
        .map((v) => `&via=${v}`)
        .join("")}`,
    ),
  requestPlan: (siteId: string, request: RoutePlanRequest) =>
    call<{ planId: string }>(`/v1/sites/${siteId}/route-plans`, {
      method: "POST",
      ...json(request),
    }),
  plan: (siteId: string, planId: string) =>
    call<PlanRow>(`/v1/sites/${siteId}/route-plans/${planId}`),
};

/** A validity state in words (TP §7); never colour alone. */
export const VALIDITY_WORDS: Record<RouteValidity["state"], string> = {
  valid: "Valid",
  needs_replan: "Needs re-plan",
  evaluating: "Checking",
  map_replaced: "Map replaced",
  tables_unavailable: "Tables unavailable",
  no_map: "No map",
};

/** A reason in plain words (CLAUDE.md §20.8: object first, then state). */
export function reasonText(r: RouteValidity["reasons"][number]): string {
  const leg = r.leg === undefined ? "" : `Leg ${r.leg + 1}: `;
  switch (r.code) {
    case "leg_changed":
      return `${leg}the robot's own search would leave the path at another node${r.node === undefined ? "" : ` (node ${r.node})`}.`;
    case "hop_missing":
      return `${leg}hop ${r.a} → ${r.b} is no longer on the map in that direction.`;
    case "hop_blind_changed":
      return `${leg}hop ${r.a} → ${r.b} changed its blind setting (obstacle avoidance).`;
    case "poi_missing":
      return "A POI on the route is no longer on the map.";
    case "poi_moved":
      return `A POI moved from node ${r.nodeBefore} to node ${r.nodeAfter}.`;
    case "stop_missing":
      return `Node ${r.node} is no longer on the map.`;
    case "dock_not_dock":
      return `Node ${r.node} is no longer a dock.`;
  }
}

/** A travel time, minutes and seconds (CLAUDE.md §20.8: always with the unit). */
export function timeText(s: number | null): string {
  if (s === null) return "—";
  const m = Math.floor(s / 60);
  const sec = Math.round(s % 60);
  return `${m}:${String(sec).padStart(2, "0")} min`;
}

export const lengthText = (m: number | null): string =>
  m === null ? "—" : `${Math.round(m * 10) / 10} m`;
