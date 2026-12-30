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

// ─── The lock rule (F-17b TP §9, F17b-D4) ──────────────────────────────────

/** A stop row, or the leg into the end dock. */
export type Target = number | "end";

/** The plan result fields `acceptPlan` reads (the F-16 result, F-17b echo). */
export interface AcceptedPlan {
  stops: {
    kind: "start" | "poi" | "end";
    poiId: string | null;
    nodeId: number;
    locked?: boolean;
    via?: number[];
  }[];
  dropped: { poiId: string | null; reason: string }[];
}

export type Edit =
  | { kind: "addStop"; poiId: string; at?: number }
  | { kind: "removeStop"; index: number }
  | { kind: "moveStop"; from: number; to: number }
  | { kind: "moveChain"; head: number; to: number }
  | { kind: "setLock"; target: Target; on: boolean }
  | { kind: "addVia"; target: Target; nodeId: number; at?: number }
  | { kind: "moveVia"; target: Target; from: number; to: number }
  | { kind: "removeVia"; target: Target; index: number }
  | { kind: "setStart"; node: number }
  | { kind: "setEnd"; node: number }
  | { kind: "setRobotModel"; code: string }
  | { kind: "unlockAll" }
  /** Removes the whole unit (chain or single stop) that row `index` belongs to. */
  | { kind: "removeChain"; index: number }
  | { kind: "acceptPlan"; result: AcceptedPlan }
  | { kind: "syncMap" };

export type Notice =
  /** `stop`: the stop's POI id, or "end" for the leg into the end dock. */
  | { kind: "leg_unlocked"; stop: string; removedVia: number[] }
  | { kind: "all_unlocked" }
  | { kind: "map_replaced" };

export interface ApplyContext {
  /** The site's current Map. */
  currentMapId: string | null;
}

export interface ApplyResult {
  intent: Intent;
  notices: Notice[];
  /** True when the edit invalidates the accepted plan (F-17b TP §2): set `doc.plan` to null. */
  planCleared: boolean;
}

/** The empty intent of a new route. */
export function emptyIntent(): Intent {
  return {
    robotModel: null,
    startNode: null,
    endNode: null,
    stops: [],
    endLocked: false,
    endVia: [],
    viaMapId: null,
  };
}

/** The first and last row of the unit (a locked chain, or one stop) that row `i` belongs to. */
export function unitBounds(intent: Intent, i: number): [number, number] {
  let head = i;
  while (head > 0 && intent.stops[head]?.locked === true) head -= 1;
  // A start-tied chain's head is row 0, locked to the start.
  let tail = i;
  while (tail + 1 < intent.stops.length && intent.stops[tail + 1]?.locked === true) tail += 1;
  return [head, tail];
}

/** Whether row `i` is the head of a chain of two or more rows. */
export function isChainHead(intent: Intent, i: number): boolean {
  const [head, tail] = unitBounds(intent, i);
  return head === i && tail > i;
}

/**
 * Move up or down (TP §9): a chain's head moves its whole block past the whole
 * neighbouring unit, so neither chain breaks; any other row moves alone.
 */
export function moveEdit(intent: Intent, i: number, by: -1 | 1): Edit | null {
  if (!isChainHead(intent, i)) {
    const to = i + by;
    return to < 0 || to >= intent.stops.length ? null : { kind: "moveStop", from: i, to };
  }
  const [head, tail] = unitBounds(intent, i);
  if (by === -1) {
    if (head === 0) return null;
    const [prevHead] = unitBounds(intent, head - 1);
    return { kind: "moveChain", head, to: prevHead };
  }
  if (tail + 1 >= intent.stops.length) return null;
  const [, nextTail] = unitBounds(intent, tail + 1);
  return { kind: "moveChain", head, to: head + (nextTail - tail) };
}

const START = "start";

/** Each locked leg's two ends, keyed by its target: the stop's POI id, or "end". */
function lockedEnds(intent: Intent): Map<string, string> {
  const out = new Map<string, string>();
  const startKey = `${START}:${intent.startNode ?? ""}`;
  intent.stops.forEach((s, i) => {
    if (!s.locked) return;
    const prev = i === 0 ? startKey : `poi:${intent.stops[i - 1]?.poiId ?? ""}`;
    out.set(s.poiId, `${prev}>poi:${s.poiId}`);
  });
  if (intent.endLocked) {
    const last = intent.stops.at(-1);
    const prev = last === undefined ? startKey : `poi:${last.poiId}`;
    out.set("end", `${prev}>end:${intent.endNode ?? ""}`);
  }
  return out;
}

function clone(intent: Intent): Intent {
  return {
    ...intent,
    stops: intent.stops.map((s) => ({ ...s, via: [...s.via] })),
    endVia: [...intent.endVia],
  };
}

function hasVia(intent: Intent): boolean {
  return intent.endVia.length > 0 || intent.stops.some((s) => s.via.length > 0);
}

function move<T>(list: T[], from: number, to: number): T[] {
  const out = [...list];
  const [item] = out.splice(from, 1);
  if (item !== undefined) out.splice(to, 0, item);
  return out;
}

/** Edits the leg into `target` in place; false when the target does not exist. */
function withLeg(
  intent: Intent,
  target: Target,
  edit: (leg: { locked: boolean; via: number[] }) => { locked: boolean; via: number[] },
): boolean {
  if (target === "end") {
    const next = edit({ locked: intent.endLocked, via: intent.endVia });
    intent.endLocked = next.locked;
    intent.endVia = next.via;
    return true;
  }
  const stop = intent.stops[target];
  if (stop === undefined) return false;
  const next = edit({ locked: stop.locked, via: stop.via });
  stop.locked = next.locked;
  stop.via = next.via;
  return true;
}

/**
 * Applies one edit to an intent, then the lock rule (TP §9): every locked leg
 * whose two ends changed is unlocked and loses its via-points, with a notice.
 * Pure: the console formats the notices with names and keeps the history.
 */
export function applyEdit(before: Intent, edit: Edit, ctx: ApplyContext): ApplyResult {
  const was = lockedEnds(before);
  const next = clone(before);
  const notices: Notice[] = [];
  let planCleared = false;
  switch (edit.kind) {
    case "addStop": {
      if (next.stops.some((s) => s.poiId === edit.poiId)) break;
      const at = edit.at ?? next.stops.length;
      next.stops.splice(at, 0, { poiId: edit.poiId, locked: false, via: [] });
      planCleared = true;
      break;
    }
    case "removeStop":
      if (next.stops[edit.index] === undefined) break;
      next.stops.splice(edit.index, 1);
      planCleared = true;
      break;
    case "moveStop":
      next.stops = move(next.stops, edit.from, edit.to);
      break;
    case "moveChain": {
      const [head, tail] = unitBounds(next, edit.head);
      const block = next.stops.splice(head, tail - head + 1);
      const to = Math.max(0, Math.min(edit.to, next.stops.length));
      next.stops.splice(to, 0, ...block);
      break;
    }
    case "setLock":
      // A lock, like a via-point, is chosen on the current Map (TP §2).
      if (edit.on && next.viaMapId === null) next.viaMapId = ctx.currentMapId;
      withLeg(next, edit.target, (leg) => {
        if (edit.on) return { locked: true, via: leg.via };
        if (leg.via.length > 0) {
          planCleared = true;
          notices.push({
            kind: "leg_unlocked",
            stop: edit.target === "end" ? "end" : (next.stops[edit.target]?.poiId ?? ""),
            removedVia: [...leg.via],
          });
        }
        return { locked: false, via: [] };
      });
      break;
    case "addVia":
      if (
        withLeg(next, edit.target, (leg) => {
          const via = [...leg.via];
          via.splice(edit.at ?? via.length, 0, edit.nodeId);
          return { locked: true, via };
        })
      ) {
        if (next.viaMapId === null) next.viaMapId = ctx.currentMapId;
        planCleared = true;
      }
      break;
    case "moveVia":
      withLeg(next, edit.target, (leg) => ({
        locked: leg.locked,
        via: move(leg.via, edit.from, edit.to),
      }));
      planCleared = true;
      break;
    case "removeVia":
      withLeg(next, edit.target, (leg) => ({
        locked: leg.locked,
        via: leg.via.filter((_, k) => k !== edit.index),
      }));
      planCleared = true;
      break;
    case "removeChain": {
      if (next.stops[edit.index] === undefined) break;
      const [head, tail] = unitBounds(next, edit.index);
      next.stops.splice(head, tail - head + 1);
      planCleared = true;
      break;
    }
    case "setStart":
      next.startNode = edit.node;
      break;
    case "setEnd":
      next.endNode = edit.node;
      break;
    case "setRobotModel":
      next.robotModel = edit.code;
      break;
    case "unlockAll":
      if (hasIntentLocks(next)) notices.push({ kind: "all_unlocked" });
      planCleared = hasVia(next);
      next.stops = next.stops.map((s) => ({ ...s, locked: false, via: [] }));
      next.endLocked = false;
      next.endVia = [];
      break;
    case "acceptPlan": {
      const prior = new Map(before.stops.map((s) => [s.poiId, s]));
      const planned = edit.result.stops.filter((s) => s.kind === "poi" && s.poiId !== null);
      const end = edit.result.stops.find((s) => s.kind === "end");
      const start = edit.result.stops.find((s) => s.kind === "start");
      const chainDropped = new Set(
        edit.result.dropped.filter((d) => d.reason === "chain_dropped").map((d) => d.poiId),
      );
      next.stops = [
        ...planned.map((s) => ({
          poiId: s.poiId as string,
          locked: s.locked === true,
          via: [...(s.via ?? [])],
        })),
        // A chain the plan could not drive stays whole, after the planned stops (TP §9).
        ...before.stops
          .filter((s) => chainDropped.has(s.poiId) && prior.has(s.poiId))
          .map((s) => ({ ...s, via: [...s.via] })),
      ];
      if (start !== undefined) next.startNode = start.nodeId;
      if (end !== undefined) {
        next.endNode = end.nodeId;
        next.endLocked = end.locked ?? next.endLocked;
        next.endVia = [...(end.via ?? next.endVia)];
      }
      break;
    }
    case "syncMap":
      if (
        next.viaMapId !== null &&
        ctx.currentMapId !== null &&
        next.viaMapId !== ctx.currentMapId
      ) {
        if (hasIntentLocks(next)) notices.push({ kind: "map_replaced" });
        planCleared = hasVia(next);
        next.stops = next.stops.map((s) => ({ ...s, locked: false, via: [] }));
        next.endLocked = false;
        next.endVia = [];
        next.viaMapId = null;
      }
      break;
  }
  // The rule: a locked leg whose ends changed unlocks and drops its via-points.
  if (edit.kind !== "unlockAll" && edit.kind !== "syncMap") {
    const now = lockedEnds(next);
    next.stops.forEach((s) => {
      if (!s.locked) return;
      const old = was.get(s.poiId);
      if (old === undefined || old === now.get(s.poiId)) return;
      if (edit.kind === "addVia" || (edit.kind === "setLock" && edit.on)) {
        // The person just locked this leg: its ends are new on purpose.
        if (edit.target !== "end" && next.stops[edit.target] === s) return;
      }
      if (s.via.length > 0) planCleared = true;
      notices.push({ kind: "leg_unlocked", stop: s.poiId, removedVia: [...s.via] });
      s.locked = false;
      s.via = [];
    });
    if (next.endLocked) {
      const old = was.get("end");
      const freshLock =
        (edit.kind === "addVia" || (edit.kind === "setLock" && edit.on)) && edit.target === "end";
      if (old !== undefined && old !== now.get("end") && !freshLock) {
        if (next.endVia.length > 0) planCleared = true;
        notices.push({ kind: "leg_unlocked", stop: "end", removedVia: [...next.endVia] });
        next.endLocked = false;
        next.endVia = [];
      }
    }
  }
  if (edit.kind === "acceptPlan") planCleared = false;
  return { intent: next, notices, planCleared };
}
