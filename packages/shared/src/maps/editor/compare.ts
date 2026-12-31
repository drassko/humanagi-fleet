/**
 * Comparing versions, and a robot's file against the draft (F-15a design §10;
 * F15a-D11; plan item 17). Every change has a stable key: `node:12`,
 * `edge:3-9`, `settings:3-9` (an edge's speed and blind flag), `zone:<uuid>`,
 * `note:<uuid>`, `key:<name>` (an unknown top-level key). A node counts as
 * moved when x or y changes by more than 1 cm.
 */
import { canonicalJson } from "../../canonical-json.js";
import type { DocEdge, DocNode, DocPoi, MapDocument, TaskValue } from "./document.js";
import { nodeYaw, POI_NODE_MOVE_M, POI_NODE_TURN_DEG } from "./poi.js";

export const MOVE_TOLERANCE_M = 0.01;

export type ChangeKind = "added" | "removed" | "moved" | "changed";

export interface Change {
  key: string;
  kind: ChangeKind;
  before: unknown;
  after: unknown;
}

const edgeKey = (e: Pick<DocEdge, "a" | "b">) => `${Math.min(e.a, e.b)}-${Math.max(e.a, e.b)}`;
// F-15d (TP §7): canonical JSON, so key order (which jsonb does not keep) never makes a change.
const same = (p: unknown, q: unknown) => canonicalJson(p) === canonicalJson(q);

interface CompareOptions {
  /**
   * Compare only what a robot's file can carry (nodes, edges, edge settings,
   * unknown keys), ignoring the platform's own fields: docks, height sources,
   * planning direction and cost, zones and notes.
   */
  robotFields?: boolean;
}

function nodeChange(before: DocNode, after: DocNode, robotFields: boolean): ChangeKind | null {
  if (
    Math.abs(before.x - after.x) > MOVE_TOLERANCE_M ||
    Math.abs(before.y - after.y) > MOVE_TOLERANCE_M
  ) {
    return "moved";
  }
  const fields: (keyof DocNode)[] = robotFields
    ? ["name", "qW", "qX", "qY", "qZ"]
    : ["name", "qW", "qX", "qY", "qZ", "dock", "zSource"];
  if (Math.abs(before.z - after.z) > MOVE_TOLERANCE_M) return "changed";
  return fields.some((f) => before[f] !== after[f]) ? "changed" : null;
}

/** The changes from `base` to `other`, in key order. */
export function compare(base: MapDocument, other: MapDocument, o: CompareOptions = {}): Change[] {
  const robotFields = o.robotFields === true;
  const out: Change[] = [];
  const baseNodes = new Map(base.nodes.map((n) => [n.id, n]));
  const otherNodes = new Map(other.nodes.map((n) => [n.id, n]));
  for (const id of [...new Set([...baseNodes.keys(), ...otherNodes.keys()])].sort(
    (a, b) => a - b,
  )) {
    const before = baseNodes.get(id);
    const after = otherNodes.get(id);
    if (before === undefined) out.push({ key: `node:${id}`, kind: "added", before: null, after });
    else if (after === undefined)
      out.push({ key: `node:${id}`, kind: "removed", before, after: null });
    else {
      const kind = nodeChange(before, after, robotFields);
      if (kind !== null) out.push({ key: `node:${id}`, kind, before, after });
    }
  }

  const baseEdges = new Map(base.edges.map((e) => [edgeKey(e), e]));
  const otherEdges = new Map(other.edges.map((e) => [edgeKey(e), e]));
  const edgeKeys = [...new Set([...baseEdges.keys(), ...otherEdges.keys()])].sort((p, q) => {
    const [pa, pb] = p.split("-").map(Number) as [number, number];
    const [qa, qb] = q.split("-").map(Number) as [number, number];
    return pa - qa || pb - qb;
  });
  for (const key of edgeKeys) {
    const before = baseEdges.get(key);
    const after = otherEdges.get(key);
    if (before === undefined) {
      out.push({ key: `edge:${key}`, kind: "added", before: null, after });
      continue;
    }
    if (after === undefined) {
      out.push({ key: `edge:${key}`, kind: "removed", before, after: null });
      continue;
    }
    if (before.speed !== after.speed || before.blind !== after.blind) {
      out.push({
        key: `settings:${key}`,
        kind: "changed",
        before: { speed: before.speed, blind: before.blind },
        after: { speed: after.speed, blind: after.blind },
      });
    }
    if (
      !robotFields &&
      (before.direction !== after.direction || before.costFactor !== after.costFactor)
    ) {
      out.push({ key: `edge:${key}`, kind: "changed", before, after });
    }
  }

  if (!robotFields) {
    for (const [kind, list, otherList] of [
      ["zone", base.zones, other.zones],
      ["note", base.notes, other.notes],
    ] as const) {
      const b = new Map<string, unknown>(list.map((x) => [x.id, x]));
      const a = new Map<string, unknown>(otherList.map((x) => [x.id, x]));
      for (const id of [...new Set([...b.keys(), ...a.keys()])].sort()) {
        const before = b.get(id);
        const after = a.get(id);
        if (before === undefined)
          out.push({ key: `${kind}:${id}`, kind: "added", before: null, after });
        else if (after === undefined)
          out.push({ key: `${kind}:${id}`, kind: "removed", before, after: null });
        else if (!same(before, after))
          out.push({ key: `${kind}:${id}`, kind: "changed", before, after });
      }
    }
    // F-15b (TP §6): POI changes; robot files carry no POIs, so robotFields mode skips them.
    const b = new Map(base.pois.map((x) => [x.id, x]));
    const a = new Map(other.pois.map((x) => [x.id, x]));
    for (const id of [...new Set([...b.keys(), ...a.keys()])].sort()) {
      const before = b.get(id);
      const after = a.get(id);
      if (before === undefined) out.push({ key: `poi:${id}`, kind: "added", before: null, after });
      else if (after === undefined)
        out.push({ key: `poi:${id}`, kind: "removed", before, after: null });
      else if (before.nodeId !== after.nodeId)
        out.push({ key: `poi:${id}`, kind: "moved", before, after });
      else if (!same(before, after)) out.push({ key: `poi:${id}`, kind: "changed", before, after });
    }
  }

  const baseKeys = new Map(base.extraKeys);
  const otherKeys = new Map(other.extraKeys);
  for (const name of [...new Set([...baseKeys.keys(), ...otherKeys.keys()])]) {
    const had = baseKeys.has(name);
    const has = otherKeys.has(name);
    const before = baseKeys.get(name);
    const after = otherKeys.get(name);
    if (!had) out.push({ key: `key:${name}`, kind: "added", before: null, after });
    else if (!has) out.push({ key: `key:${name}`, kind: "removed", before, after: null });
    else if (!same(before, after)) out.push({ key: `key:${name}`, kind: "changed", before, after });
  }
  return out;
}

export interface Conflict {
  key: string;
  base: unknown;
  robot: unknown;
  draft: unknown;
  /** Why the two sides disagree; F-15b adds a robot deleting or moving a node that carries a POI. */
  reason: "both_changed" | "deleted_but_connected" | "poi_node_deleted" | "poi_node_moved";
}

export interface ThreeWay {
  /** The robot's changes that the draft doesn't contradict. */
  changes: Change[];
  /** Each offers "take the robot's" or "keep the draft's". */
  conflicts: Conflict[];
  /**
   * Ids absent from the base and present in both the draft and the robot's
   * file. A draft-only collision is resolved by giving the draft node a new
   * id; a published one blocks accepting and is resolved on the robot.
   */
  collisions: { draftOnly: number[]; published: number[] };
  /** Nodes the robot added outside the id window it was given. */
  outsideWindow: number[];
}

export interface ThreeWayOptions {
  /** The robot's id window, from its latest handover: [start, end). */
  window: { start: number; end: number } | null;
  /** Node ids of the Map's current published version (collisions with them block). */
  publishedIds: ReadonlySet<number>;
}

/** The robot's changes against its base, set against the draft's own changes since that base. */
export function threeWay(
  base: MapDocument,
  draft: MapDocument,
  robot: MapDocument,
  o: ThreeWayOptions,
): ThreeWay {
  const robotChanges = compare(base, robot, { robotFields: true });
  const draftChanges = new Map(compare(base, draft, { robotFields: true }).map((c) => [c.key, c]));
  const baseIds = new Set(base.nodes.map((n) => n.id));
  const draftIds = new Set(draft.nodes.map((n) => n.id));
  const result: ThreeWay = {
    changes: [],
    conflicts: [],
    collisions: { draftOnly: [], published: [] },
    outsideWindow: [],
  };
  const collided = new Set<number>();
  const poiNodes = new Map(draft.pois.map((p) => [p.nodeId, p]));

  for (const change of robotChanges) {
    // F-15b (TP §6): a POI's node deleted or re-posed by the robot is listed in place of any other conflict.
    if (change.key.startsWith("node:") && poiNodes.has(Number(change.key.slice(5)))) {
      const id = Number(change.key.slice(5));
      const poi = poiNodes.get(id);
      if (change.kind === "removed") {
        result.conflicts.push({
          key: change.key,
          base: change.before,
          robot: null,
          draft: poi ?? null,
          reason: "poi_node_deleted",
        });
        continue;
      }
      if (change.kind === "moved" || change.kind === "changed") {
        const was = change.before as DocNode;
        const now = change.after as DocNode;
        const moved = Math.hypot(now.x - was.x, now.y - was.y);
        const d = Math.abs(((nodeYaw(now) - nodeYaw(was)) * 180) / Math.PI) % 360;
        if (moved > POI_NODE_MOVE_M || (d > 180 ? 360 - d : d) > POI_NODE_TURN_DEG) {
          result.conflicts.push({
            key: change.key,
            base: change.before,
            robot: change.after,
            draft: poi ?? null,
            reason: "poi_node_moved",
          });
          continue;
        }
      }
    }
    if (change.key.startsWith("node:") && change.kind === "added") {
      const id = Number(change.key.slice(5));
      if (o.window !== null && (id < o.window.start || id >= o.window.end))
        result.outsideWindow.push(id);
      if (!baseIds.has(id) && draftIds.has(id)) {
        collided.add(id);
        if (o.publishedIds.has(id)) result.collisions.published.push(id);
        else result.collisions.draftOnly.push(id);
        if (o.publishedIds.has(id)) continue;
      }
    }
    if (change.key.startsWith("node:") && change.kind === "removed") {
      const id = Number(change.key.slice(5));
      const connectedSince = [...draftChanges.values()].some(
        (d) =>
          d.key.startsWith("edge:") &&
          d.kind === "added" &&
          d.key.slice(5).split("-").map(Number).includes(id),
      );
      if (connectedSince) {
        result.conflicts.push({
          key: change.key,
          base: change.before,
          robot: null,
          draft: draft.nodes.find((n) => n.id === id) ?? null,
          reason: "deleted_but_connected",
        });
        continue;
      }
    }
    const theirs = draftChanges.get(change.key);
    if (theirs !== undefined && !collided.has(Number(change.key.slice(5)))) {
      if (theirs.kind === change.kind && same(theirs.after, change.after)) continue;
      result.conflicts.push({
        key: change.key,
        base: change.before,
        robot: change.after,
        draft: theirs.after,
        reason: "both_changed",
      });
      continue;
    }
    result.changes.push(change);
  }
  result.collisions.draftOnly.sort((a, b) => a - b);
  result.collisions.published.sort((a, b) => a - b);
  result.outsideWindow.sort((a, b) => a - b);
  return result;
}

/** One changed capture setting between two placements of a POI (F-15d TP §7). */
export interface TaskChange {
  slot: string;
  param: string;
  before: TaskValue | undefined;
  after: TaskValue | undefined;
}

/** The capture settings that differ between two placements of a POI, by slot and parameter. */
export function taskChanges(before: DocPoi, after: DocPoi): TaskChange[] {
  const out: TaskChange[] = [];
  const slots = [...new Set([...Object.keys(before.tasks), ...Object.keys(after.tasks)])].sort();
  for (const slot of slots) {
    const b = before.tasks[slot]?.params ?? {};
    const a = after.tasks[slot]?.params ?? {};
    for (const param of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort()) {
      if (b[param] !== a[param]) out.push({ slot, param, before: b[param], after: a[param] });
    }
  }
  return out;
}
