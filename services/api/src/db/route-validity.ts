/**
 * The drivability check (F-17a TP §3; plan item 8): whether a stored route
 * version would be driven the same way on a map version. It never re-plans:
 * it walks the stored node lists on that version's travel tables, so a cheaper
 * path elsewhere or a cost change cannot flag a route (F17-D4). Pure; the
 * database reads and the insert are `routes.ts`'s.
 */
import type { SpeedChangedNote, StoredLeg, ValidityReason } from "@humanagi/shared/routes";
import { walkStored, type Tables } from "./route-tables.js";

export interface StoredRoute {
  startNode: number;
  endNode: number;
  stops: { poiId: string; nodeId: number }[];
  legs: StoredLeg[];
  timeS: number;
}

export interface VersionFacts {
  /** The version's route nodes, and whether each is a dock (node 0 or `route_nodes.dock`). */
  nodes: ReadonlyMap<number, { dock: boolean }>;
  /** The version's POIs: POI id → node. */
  pois: ReadonlyMap<string, number>;
}

export interface Drivability {
  state: "valid" | "needs_replan";
  reasons: ValidityReason[];
  notes: SpeedChangedNote[];
  timeS: number;
}

/** A dock is node 0 (the recovery home) or a node marked as a dock (TP §2). */
export function isDock(nodeId: number, facts: VersionFacts): boolean {
  return nodeId === 0 ? facts.nodes.has(0) : (facts.nodes.get(nodeId)?.dock ?? false);
}

export function checkDrivability(route: StoredRoute, facts: VersionFacts, t: Tables): Drivability {
  const reasons: ValidityReason[] = [];
  for (const node of [route.startNode, ...route.stops.map((s) => s.nodeId), route.endNode]) {
    if (
      !facts.nodes.has(node) &&
      !reasons.some((r) => r.code === "stop_missing" && r.node === node)
    ) {
      reasons.push({ code: "stop_missing", node });
    }
  }
  for (const node of new Set([route.startNode, route.endNode])) {
    if (facts.nodes.has(node) && !isDock(node, facts))
      reasons.push({ code: "dock_not_dock", node });
  }
  for (const stop of route.stops) {
    const now = facts.pois.get(stop.poiId);
    if (now === undefined) reasons.push({ code: "poi_missing", poiId: stop.poiId });
    else if (now !== stop.nodeId) {
      reasons.push({
        code: "poi_moved",
        poiId: stop.poiId,
        nodeBefore: stop.nodeId,
        nodeAfter: now,
      });
    }
  }

  const speedHops: SpeedChangedNote["hops"] = [];
  let time = 0;
  let walked = true;
  route.legs.forEach((leg, index) => {
    const walk = walkStored(t, leg.nodes);
    if (!walk.ok) {
      walked = false;
      reasons.push({ code: "hop_missing", leg: index, a: walk.missing.a, b: walk.missing.b });
      return;
    }
    time += walk.timeS;
    const blindChanged = walk.hops.find((h, k) => h.blind !== leg.hops[k]?.blind);
    if (blindChanged !== undefined) {
      reasons.push({ code: "hop_blind_changed", leg: index, a: blindChanged.a, b: blindChanged.b });
    }
    const anchorsSame =
      walk.anchors.length === leg.anchors.length &&
      walk.anchors.every((n, k) => n === leg.anchors[k]);
    if (!anchorsSame) {
      const k = walk.anchors.findIndex((n, i) => n !== leg.anchors[i]);
      const node = k >= 0 ? walk.anchors[k] : walk.anchors[leg.anchors.length];
      reasons.push({ code: "leg_changed", leg: index, ...(node === undefined ? {} : { node }) });
    }
    walk.hops.forEach((h, k) => {
      const before = leg.hops[k];
      if (before !== undefined && before.speedMps !== h.speedMps) {
        speedHops.push({
          leg: index,
          a: h.a,
          b: h.b,
          speedBefore: before.speedMps,
          speedAfter: h.speedMps,
        });
      }
    });
  });

  const timeS = walked ? Math.round(time * 1000) / 1000 : route.timeS;
  if (reasons.length > 0) return { state: "needs_replan", reasons, notes: [], timeS };
  const notes: SpeedChangedNote[] =
    speedHops.length === 0
      ? []
      : [{ code: "speed_changed", hops: speedHops, timeBefore: route.timeS, timeAfter: timeS }];
  return { state: "valid", reasons: [], notes, timeS };
}
