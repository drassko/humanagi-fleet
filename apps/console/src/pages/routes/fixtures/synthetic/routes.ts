// Synthetic test data: not real routes, maps or people (CLAUDE.md §5.2). UI data for the route
// page tests; no physics is asserted on it.
import { SITE_A } from "@humanagi/shared/access/fixtures";
import type { RouteValidity, StoredLeg } from "@humanagi/shared/routes";
import { MAP_CURRENT, SITES } from "../../../maps/fixtures/synthetic/maps";

export { SITE_A, SITES };

export const ROUTE = "7a000000-0000-4000-8000-000000000001";
export const POI_A = "7b000000-0000-4000-8000-000000000001";
export const POI_B = "7b000000-0000-4000-8000-000000000002";
export const PLAN = "7c000000-0000-4000-8000-000000000001";

const node = (id: number, x: number, dock = false) => ({
  id,
  name: id === 0 ? "home" : null,
  x,
  y: 0,
  z: 0.4,
  heading: 0,
  qw: 1,
  qx: 0,
  qy: 0,
  qz: 0,
  neighbors: [],
  dock,
  zSource: "robot",
});
const edge = (a: number, b: number) => ({
  a,
  b,
  speed: null,
  blind: false,
  direction: "both",
  costFactor: null,
  lengthM: 2,
});

/** A three-node line: home 0, then 1 and 2, the graph read's shape. */
export const GRAPH = {
  nodes: [node(0, 0), node(1, 2), node(2, 4)],
  edges: [edge(0, 1), edge(1, 2)],
  settings: { assumedRobotSpeedMps: 0.5 },
  header: { mapId: null, mapName: null, graphId: null, graphName: null },
  extraKeys: [],
};

export const POIS = {
  items: [
    { poiId: POI_A, nodeId: 1, name: "Pump P-1", sensorPlatformType: null, aim: [], tasks: {} },
    { poiId: POI_B, nodeId: 2, name: "Valve V-2", sensorPlatformType: null, aim: [], tasks: {} },
  ],
};

export const MAPS = {
  currentMapId: MAP_CURRENT,
  maps: [
    {
      id: MAP_CURRENT,
      robotMapId: null,
      robotGraphId: null,
      replacedBy: null,
      currentVersion: 2,
      versions: [
        {
          number: 2,
          origin: "published",
          note: null,
          createdAt: "2026-12-23T09:00:00.000Z",
          createdBy: "0e000000-0000-4000-8000-000000000001",
        },
      ],
    },
  ],
};

const hop = (a: number, b: number) => ({
  a,
  b,
  lengthM: 2,
  speedMps: 0.5,
  speedSource: "assumed" as const,
  blind: false,
  timeS: 4,
});

export const leg = (nodes: number[]): StoredLeg => ({
  from: nodes[0] ?? 0,
  to: nodes.at(-1) ?? 0,
  nodes,
  anchors: [nodes.at(-1) ?? 0],
  hops: nodes.slice(1).map((b, i) => hop(nodes[i] ?? 0, b)),
  lengthM: 2 * (nodes.length - 1),
  timeS: 4 * (nodes.length - 1),
});

export const validity = (state: RouteValidity["state"], over: Partial<RouteValidity> = {}) => ({
  state,
  mapVersion: 2,
  engineVersion: 1,
  reasons: [],
  notes: [],
  timeS: state === "valid" || state === "needs_replan" ? 16 : null,
  checkedAt: null,
  ...over,
});

export const version = (number: number) => ({
  id: "7d000000-0000-4000-8000-000000000001",
  routeId: ROUTE,
  number,
  mapVersion: 2,
  engineVersion: 1,
  robotModel: "GO2-W",
  startNode: 0,
  endNode: 0,
  stops: [{ poiId: POI_A, nodeId: 1 }],
  legs: [leg([0, 1]), leg([1, 0])],
  lengthM: 4,
  timeS: 8,
  planId: null,
  note: null,
  publishedBy: { personId: "0e000000-0000-4000-8000-000000000001", name: "Ana Manager" },
  publishedAt: "2026-12-23T10:00:00.000Z",
});

export const draft = (holder: string | null, document: Record<string, unknown>) => ({
  routeId: ROUTE,
  revision: 1,
  state: "editing",
  holder: holder === null ? null : { personId: holder, name: "Ana Manager" },
  leaseExpiresAt: holder === null ? null : "2099-01-01T00:00:00.000Z",
  fencing: 1,
  document,
});
