/**
 * The editor's validation and the ratchet (F-15a design §5; F15a-D5, D14,
 * D17, R9; plan item 14). Runs in the editor on every change and in the api
 * on every save and at publish. A finding names one element, so deleting one
 * node of an inherited island leaves the other nodes' findings inherited.
 */
import { EDGE_SPEED_MIN } from "../constants.js";
import type { DocNode, DocZone, MapDocument } from "./document.js";
import { poiFindings, type SensorPlatformTypeView } from "./poi.js";
import {
  corridorTouches,
  pointInPolygon,
  segmentIntersects,
  selfIntersects,
  type Point,
} from "./geometry.js";

export type Severity = "blocks" | "inheritable" | "warning";

export type Rule =
  | "edge_crosses_wall"
  | "edge_crosses_no_go"
  | "node_in_no_go"
  | "speed_limit_too_low"
  | "zone_self_intersects"
  | "node_zero_missing"
  | "island"
  | "duplicate_name"
  | "corridor_touches_no_go"
  | "blind_edge_in_zone"
  // F-15b (TP §4): points of interest and their aims.
  | "poi_unreachable"
  | "poi_name_repeated"
  | "aim_slot_unknown"
  | "aim_no_gimbal"
  | "aim_gimbal_limit"
  | "aim_gimbal_mount"
  | "aim_body_pitch"
  | "poi_no_aim"
  | "poi_node_pose_changed"
  // F-15d (TP §5): capture settings; never inheritable.
  | "task_slot_stray"
  | "task_sensor_unknown"
  | "task_no_action"
  | "task_action_unknown"
  | "task_param_unknown"
  | "task_param_type"
  | "task_param_fixed"
  | "task_param_required"
  | "task_param_range"
  | "task_param_unconfirmed";

export interface Finding {
  rule: Rule;
  /**
   * One element: `node:12`, `edge:3-9`, `zone:<uuid>`, `poi:<uuid>`, `poi:<uuid>:<step>`, or
   * `poi:<uuid>:task:<slot>[:<param>]` (F-15d).
   */
  id: string;
  severity: Severity;
  detail: string;
}

/** A finding's identity, the rule plus one element (`island:node:12`). */
export const identityOf = (f: Pick<Finding, "rule" | "id">): string => `${f.rule}:${f.id}`;

const nodeKey = (id: number) => `node:${id}`;
const edgeKey = (a: number, b: number) => `edge:${Math.min(a, b)}-${Math.max(a, b)}`;
const zoneKey = (id: string) => `zone:${id}`;

/** Whether a height lies in a zone's band; a band with no limit covers every height. */
export function inBand(zone: Pick<DocZone, "zMin" | "zMax">, z: number): boolean {
  return (zone.zMin === null || z >= zone.zMin) && (zone.zMax === null || z <= zone.zMax);
}

/** The node ids not connected to node 0, or to the lowest id when node 0 is absent. */
export function islands(doc: Pick<MapDocument, "nodes" | "edges">): number[] {
  if (doc.nodes.length === 0) return [];
  const ids = doc.nodes.map((n) => n.id);
  const root = ids.includes(0) ? 0 : Math.min(...ids);
  const adjacent = new Map<number, number[]>(ids.map((id) => [id, []]));
  for (const e of doc.edges) {
    adjacent.get(e.a)?.push(e.b);
    adjacent.get(e.b)?.push(e.a);
  }
  const seen = new Set([root]);
  const stack = [root];
  while (stack.length > 0) {
    for (const next of adjacent.get(stack.pop() as number) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        stack.push(next);
      }
    }
  }
  return ids.filter((id) => !seen.has(id)).sort((a, b) => a - b);
}

const xy = (n: DocNode): Point => [n.x, n.y];

/** What validate needs for the POI rules (F-15b TP §4): the base version and the sensor platform types. */
export interface ValidateOptions {
  base?: MapDocument | null;
  types?: readonly SensorPlatformTypeView[];
}

/**
 * Every finding of design §5's table but the ground check, which the publish
 * job runs; with `types`, F-15b's POI rules too.
 */
export function validate(doc: MapDocument, o: ValidateOptions = {}): Finding[] {
  const out = new Map<string, Finding>();
  const add = (f: Finding) => {
    const key = identityOf(f);
    if (!out.has(key)) out.set(key, f);
  };
  const nodes = new Map(doc.nodes.map((n) => [n.id, n]));

  for (const zone of doc.zones) {
    if (selfIntersects(zone.geometry)) {
      add({
        rule: "zone_self_intersects",
        id: zoneKey(zone.id),
        severity: "blocks",
        detail: `${zone.name ?? "A zone"} crosses itself.`,
      });
    }
    if (zone.kind === "speed" && (zone.speedLimitMps ?? 0) < EDGE_SPEED_MIN) {
      add({
        rule: "speed_limit_too_low",
        id: zoneKey(zone.id),
        severity: "blocks",
        detail: `${zone.name ?? "A speed zone"} is below the robot's minimum of ${EDGE_SPEED_MIN} m/s.`,
      });
    }
  }

  for (const node of doc.nodes) {
    for (const zone of doc.zones) {
      if (zone.kind === "no_go" && zone.geometry.type === "Polygon" && inBand(zone, node.z)) {
        if (pointInPolygon(xy(node), zone.geometry)) {
          add({
            rule: "node_in_no_go",
            id: nodeKey(node.id),
            severity: "blocks",
            detail: `Node ${node.id} is inside ${zone.name ?? "a no-go zone"}.`,
          });
        }
      }
    }
  }

  for (const edge of doc.edges) {
    const a = nodes.get(edge.a);
    const b = nodes.get(edge.b);
    if (a === undefined || b === undefined) continue;
    for (const zone of doc.zones) {
      // An edge is checked against a zone when either end is in the zone's band.
      if (!inBand(zone, a.z) && !inBand(zone, b.z)) continue;
      const key = edgeKey(edge.a, edge.b);
      if (zone.kind === "wall" && segmentIntersects(xy(a), xy(b), zone.geometry)) {
        add({
          rule: "edge_crosses_wall",
          id: key,
          severity: "blocks",
          detail: `Edge ${edge.a}–${edge.b} crosses ${zone.name ?? "a wall"}.`,
        });
      } else if (zone.kind === "no_go" && segmentIntersects(xy(a), xy(b), zone.geometry)) {
        add({
          rule: "edge_crosses_no_go",
          id: key,
          severity: "blocks",
          detail: `Edge ${edge.a}–${edge.b} crosses ${zone.name ?? "a no-go zone"}.`,
        });
      } else if (zone.kind === "no_go" && corridorTouches(xy(a), xy(b), zone.geometry)) {
        add({
          rule: "corridor_touches_no_go",
          id: key,
          severity: "warning",
          detail: `Edge ${edge.a}–${edge.b} passes within 0.7 m of ${zone.name ?? "a no-go zone"}.`,
        });
      }
      if (edge.blind && zone.kind !== "wall" && corridorTouches(xy(a), xy(b), zone.geometry)) {
        add({
          rule: "blind_edge_in_zone",
          id: key,
          severity: "warning",
          detail: `Edge ${edge.a}–${edge.b} is blind (obstacle avoidance off) inside ${zone.name ?? "a zone"}.`,
        });
      }
    }
  }

  if (doc.nodes.length > 0 && !nodes.has(0)) {
    add({
      rule: "node_zero_missing",
      id: nodeKey(0),
      severity: "inheritable",
      detail: "Node 0, the robot's recovery home, is missing.",
    });
  }
  for (const id of islands(doc)) {
    add({
      rule: "island",
      id: nodeKey(id),
      severity: "inheritable",
      detail: `Node ${id} isn't connected to node ${nodes.has(0) ? 0 : "with the lowest id"}.`,
    });
  }
  const named = new Map<string, number[]>();
  for (const n of doc.nodes) if (n.name) named.set(n.name, [...(named.get(n.name) ?? []), n.id]);
  for (const [name, ids] of named) {
    if (ids.length < 2) continue;
    for (const id of ids) {
      add({
        rule: "duplicate_name",
        id: nodeKey(id),
        severity: "inheritable",
        detail: `The name "${name}" is used by nodes ${ids.join(", ")}.`,
      });
    }
  }
  if (o.types !== undefined) {
    for (const f of poiFindings(doc, o.base ?? null, o.types)) add(f);
  }
  return [...out.values()];
}

export interface Ratchet {
  /** Never publishable as they are: blocking findings, and inheritable ones the base lacked. */
  blocking: Finding[];
  /** In the base version too: publishable once the person acknowledges each. */
  inheritable: Finding[];
  warnings: Finding[];
}

/**
 * The ratchet (F15a-D5, D14, R9): an inheritable finding is inherited when the
 * same identity appears in `baseFindings`, the validator run on the draft's
 * base version with today's rules; otherwise it blocks.
 */
export function ratchet(findings: Finding[], baseFindings: Finding[]): Ratchet {
  const base = new Set(baseFindings.map(identityOf));
  const result: Ratchet = { blocking: [], inheritable: [], warnings: [] };
  for (const f of findings) {
    if (f.severity === "warning") result.warnings.push(f);
    else if (f.severity === "inheritable" && base.has(identityOf(f))) result.inheritable.push(f);
    else result.blocking.push(f);
  }
  return result;
}
