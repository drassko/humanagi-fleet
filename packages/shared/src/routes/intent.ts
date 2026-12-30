/**
 * F-17b route intent (TP §2, §9): what a person chose in a draft — the robot
 * model, the docks, the ordered stops and each leg's lock and via-points. Legs
 * are not intent; they are derived on a map version.
 *
 * The end leg is spelled three ways, each following its own document's shape:
 * `end: { nodeId, locked, via }` in the plan request, `endLocked`/`endVia` in
 * the draft and version JSON, `end_locked`/`end_via` in `app.route_versions`.
 * This module holds the one mapping between them.
 */
import type { RouteDraftDocument, RoutePlanRequest } from "./index.js";

export interface IntentStop {
  poiId: string;
  /** This stop comes right after the row before it (or the start, for the first row). */
  locked: boolean;
  /** The via-points of the leg into this stop. */
  via: number[];
}

export interface Intent {
  robotModel: string | null;
  startNode: number | null;
  endNode: number | null;
  stops: IntentStop[];
  endLocked: boolean;
  endVia: number[];
  /** The Map the via-points were chosen on; null before the first via-point. */
  viaMapId: string | null;
}

/** A draft document's intent, with the F-17b fields defaulted for older drafts. */
export function intentOf(doc: RouteDraftDocument): Intent {
  return {
    robotModel: doc.robotModel,
    startNode: doc.startNode,
    endNode: doc.endNode,
    stops: doc.stops.map((s) => ({
      poiId: s.poiId,
      locked: s.locked === true,
      via: [...(s.via ?? [])],
    })),
    endLocked: doc.endLocked === true,
    endVia: [...(doc.endVia ?? [])],
    viaMapId: doc.viaMapId ?? null,
  };
}

/** The draft document fields an intent writes (legs and plan are the caller's). */
export function draftFields(
  intent: Intent,
): Pick<
  RouteDraftDocument,
  "robotModel" | "startNode" | "endNode" | "stops" | "endLocked" | "endVia" | "viaMapId"
> {
  return {
    robotModel: intent.robotModel,
    startNode: intent.startNode,
    endNode: intent.endNode,
    stops: intent.stops.map((s) => ({ poiId: s.poiId, locked: s.locked, via: [...s.via] })),
    endLocked: intent.endLocked,
    endVia: [...intent.endVia],
    viaMapId: intent.viaMapId,
  };
}

/** The plan request's stops and end for an intent (TP §6). */
export function requestFields(intent: Intent): Pick<RoutePlanRequest, "stops" | "start" | "end"> {
  return {
    stops: intent.stops.map((s) => ({
      poiId: s.poiId,
      ...(s.locked ? { locked: true } : {}),
      ...(s.via.length > 0 ? { via: [...s.via] } : {}),
    })),
    ...(intent.startNode === null ? {} : { start: { nodeId: intent.startNode } }),
    ...(intent.endNode === null
      ? {}
      : {
          end: {
            nodeId: intent.endNode,
            ...(intent.endLocked ? { locked: true } : {}),
            ...(intent.endVia.length > 0 ? { via: [...intent.endVia] } : {}),
          },
        }),
  };
}

/** What a route version stores of its intent (the version view and its row). */
export interface VersionIntent {
  robotModel: string;
  startNode: number;
  endNode: number;
  stops: { poiId: string; locked?: boolean; via?: number[] }[];
  endLocked: boolean;
  endVia: number[];
  mapId: string;
}

/**
 * The intent a draft reopens with from a version (TP §2): its locks and
 * via-points only when the version's Map is the site's current Map, because node
 * ids do not carry across a re-map.
 */
export function intentFromVersion(v: VersionIntent, currentMapId: string | null): Intent {
  const same = currentMapId !== null && v.mapId === currentMapId;
  return {
    robotModel: v.robotModel,
    startNode: v.startNode,
    endNode: v.endNode,
    stops: v.stops.map((s) => ({
      poiId: s.poiId,
      locked: same && s.locked === true,
      via: same ? [...(s.via ?? [])] : [],
    })),
    endLocked: same && v.endLocked,
    endVia: same ? [...v.endVia] : [],
    viaMapId: same ? v.mapId : null,
  };
}

/** Whether an intent has any lock or via-point. */
export function hasIntentLocks(intent: Intent): boolean {
  return (
    intent.endLocked ||
    intent.endVia.length > 0 ||
    intent.stops.some((s) => s.locked || s.via.length > 0)
  );
}
