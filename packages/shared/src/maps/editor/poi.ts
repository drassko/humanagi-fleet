/**
 * Points of interest (F-15b design TP §3–§5; plan item 4): the aim checks,
 * the candidates from named nodes, the rays, and the POI edits. Browser-safe,
 * like the rest of the editor core. Angles are in the stored frame of
 * ADR-0057: relative to the robot standing at the node with the node's
 * heading; pan positive turns clockwise seen from above, tilt positive looks
 * up, body pitch positive is nose-down.
 */
import type { DocNode, DocPoi, AimStep, MapDocument, TaskValue } from "./document.js";
import { EditRefused } from "./edit.js";
import { pruneTasks, taskFindings } from "./tasks.js";
import { islands, type Finding } from "./validate.js";

/** A node moved more than this, or turned more than POI_NODE_TURN_DEG, re-points its POI's aim (TP §4, §6). */
export const POI_NODE_MOVE_M = 0.5;
export const POI_NODE_TURN_DEG = 10;
export const MAX_AIM_STEPS = 8;

/** One axis of a gimbal: its limits in degrees and whether the descriptor confirms them. */
export interface AxisLimit {
  minDeg: number;
  maxDeg: number;
  confirmed: boolean;
}

/** A sensor platform type as `GET …/sensor-platform-types` serves it (TP §8). */
export interface SensorPlatformTypeView {
  id: string;
  major: number;
  version: string;
  /** Whether the tenant holds a kit of this type now. */
  held: boolean;
  slots: SlotView[];
  /** The first actuator with pan and tilt axes, or null (TP §4). */
  gimbal: { id: string; pan: AxisLimit; tilt: AxisLimit } | null;
  robotModels: string[];
}

/** One parameter of a slot's POI action, as the view serves it (F-15d TP §4). */
export interface ParamView {
  type: "number" | "integer" | "boolean" | "enum" | "string";
  values?: string[];
  min?: number;
  max?: number;
  exclusiveMin?: number;
  exclusiveMax?: number;
  default?: TaskValue;
  unit?: "degC" | "deg" | "s" | "ms" | "m" | "Hz" | "dB" | "ratio";
  nullable?: boolean;
  /** Absent in the descriptor means `reject`. */
  outOfRange: "clamp" | "reject";
  fixed?: TaskValue;
  /** False when the descriptor's `unconfirmed` list covers the parameter. */
  confirmed: boolean;
}

/** A slot of a sensor platform type (F-15b TP §8; F-15d TP §4 adds the sensor type and action). */
export interface SlotView {
  slot: string;
  mountParent: string | null;
  mountConfirmed: boolean;
  /** null: the slot's sensor type is not in the catalogue. */
  sensorType: { id: string; major: number; version: string; name: string } | null;
  /** The sensor type's POI action, or null when it has none. */
  action: {
    id: string;
    params: Record<string, ParamView>;
    /** Parameters set once per run, left out of `params` until F-18 (TP §6). */
    runLevel: string[];
  } | null;
}

/**
 * Body pitch ranges per robot model (TP §4), in degrees, positive nose-down.
 * A2-W: docs/inputs/sensors/edge-code/docs/BODY_TILT_PLAN.md and
 * docs/inputs/sensors/SOURCE.md ("nose-down positive, at most 34.4°"),
 * unconfirmed for every A2-W. Moves to robot_models when the robot specs are
 * confirmed (CLAUDE.md §22).
 */
export const BODY_PITCH_RANGES: Readonly<
  Record<string, { minDeg: number; maxDeg: number; confirmed: boolean; source: string }>
> = {
  "A2-W": {
    minDeg: 0,
    maxDeg: 34.4,
    confirmed: false,
    source: "docs/inputs/sensors/edge-code/docs/BODY_TILT_PLAN.md",
  },
};

/** A node's heading (yaw), radians counter-clockwise, from its quaternion. */
export function nodeYaw(n: Pick<DocNode, "qW" | "qX" | "qY" | "qZ">): number {
  return Math.atan2(2 * (n.qW * n.qZ + n.qX * n.qY), 1 - 2 * (n.qY * n.qY + n.qZ * n.qZ));
}

/** A ray's map bearing in radians: the node's yaw turned clockwise by the pan (TP §3). */
export function rayBearing(nodeYawRad: number, panDeg: number): number {
  return nodeYawRad - (panDeg * Math.PI) / 180;
}

/** The pan in force at each step that captures (0° until a step sets one), for the rays. */
export function capturePans(aim: readonly AimStep[]): { step: number; panDeg: number }[] {
  const out: { step: number; panDeg: number }[] = [];
  let pan = 0;
  aim.forEach((s, i) => {
    if (s.gimbal !== undefined) pan = s.gimbal.panDeg;
    if (s.capture.length > 0) out.push({ step: i + 1, panDeg: pan });
  });
  return out;
}

const poiKey = (id: string) => `poi:${id}`;
const stepKey = (id: string, step: number) => `poi:${id}:${step}`;
const deg = (rad: number) => (rad * 180) / Math.PI;
const turn = (a: number, b: number) => {
  const d = Math.abs(deg(a - b)) % 360;
  return d > 180 ? 360 - d : d;
};
const fmt = (n: number) => `${Math.round(n * 10) / 10}`;
const typeKey = (t: { id: string; major: number }) => `${t.id}@${t.major}`;

/**
 * The POI findings of TP §4. `base` is the draft's base version (null skips
 * `poi_node_pose_changed`); `types` the sensor platform types the aims name.
 */
export function poiFindings(
  doc: MapDocument,
  base: MapDocument | null,
  types: readonly SensorPlatformTypeView[],
): Finding[] {
  const out: Finding[] = [];
  const byType = new Map(types.map((t) => [typeKey(t), t]));
  const nodes = new Map(doc.nodes.map((n) => [n.id, n]));
  const baseNodes = new Map((base?.nodes ?? []).map((n) => [n.id, n]));
  const cut = new Set(islands(doc));
  const names = new Map<string, number>();
  for (const p of doc.pois)
    names.set(p.name.toLowerCase(), (names.get(p.name.toLowerCase()) ?? 0) + 1);

  for (const p of doc.pois) {
    if (cut.has(p.nodeId)) {
      out.push({
        rule: "poi_unreachable",
        id: poiKey(p.id),
        severity: "blocks",
        detail: `${p.name} is on a node not reachable from node 0`,
      });
    }
    if ((names.get(p.name.toLowerCase()) ?? 0) > 1) {
      out.push({
        rule: "poi_name_repeated",
        id: poiKey(p.id),
        severity: "blocks",
        detail: `Two POIs are named ${p.name}`,
      });
    }
    if (p.aim.length === 0) {
      out.push({ rule: "poi_no_aim", id: poiKey(p.id), severity: "warning", detail: "No aim yet" });
    }
    const node = nodes.get(p.nodeId);
    const was = baseNodes.get(p.nodeId);
    if (base !== null && node !== undefined && was !== undefined) {
      const moved = Math.hypot(node.x - was.x, node.y - was.y);
      const turned = turn(nodeYaw(node), nodeYaw(was));
      if (moved > POI_NODE_MOVE_M || turned > POI_NODE_TURN_DEG) {
        out.push({
          rule: "poi_node_pose_changed",
          id: poiKey(p.id),
          severity: "warning",
          detail:
            turned > POI_NODE_TURN_DEG
              ? `Node ${p.nodeId} turned ${fmt(turned)}° since the base version; check ${p.name}'s aim`
              : `Node ${p.nodeId} moved ${fmt(moved)} m since the base version; check ${p.name}'s aim`,
        });
      }
    }
    if (p.aim.length === 0 || p.sensorPlatformType === null) continue;
    const type = byType.get(typeKey(p.sensorPlatformType));
    p.aim.forEach((s, i) => out.push(...stepFindings(p, s, i + 1, type)));
  }
  out.push(...taskFindings(doc, types));
  return out;
}

function stepFindings(
  p: DocPoi,
  s: AimStep,
  step: number,
  type: SensorPlatformTypeView | undefined,
): Finding[] {
  const out: Finding[] = [];
  const id = stepKey(p.id, step);
  const slots = new Map((type?.slots ?? []).map((x) => [x.slot, x]));
  for (const slot of s.capture) {
    if (!slots.has(slot)) {
      out.push({
        rule: "aim_slot_unknown",
        id,
        severity: "blocks",
        detail: `Step ${step} captures with '${slot}', which this kit doesn't have`,
      });
    }
  }
  if (s.gimbal !== undefined && type !== undefined) {
    const g = type.gimbal;
    if (g === null) {
      out.push({ rule: "aim_no_gimbal", id, severity: "blocks", detail: "This kit has no gimbal" });
    } else {
      for (const [axis, value, limit] of [
        ["Pan", s.gimbal.panDeg, g.pan],
        ["Tilt", s.gimbal.tiltDeg, g.tilt],
      ] as const) {
        if (value < limit.minDeg || value > limit.maxDeg) {
          out.push({
            rule: "aim_gimbal_limit",
            id,
            severity: limit.confirmed ? "blocks" : "warning",
            detail: `${axis} ${fmt(value)}° is outside the gimbal's ${fmt(limit.minDeg)}° to ${fmt(limit.maxDeg)}°${limit.confirmed ? "" : " (unconfirmed)"}`,
          });
        }
      }
      const unsure = s.capture.some((slot) => {
        const m = slots.get(slot);
        return m !== undefined && (m.mountParent !== g.id || !m.mountConfirmed);
      });
      if (unsure) {
        out.push({
          rule: "aim_gimbal_mount",
          id,
          severity: "warning",
          detail: "The gimbal mount of this slot is unconfirmed",
        });
      }
    }
  }
  if (s.bodyPitchDeg !== undefined && type !== undefined) {
    for (const model of type.robotModels) {
      const range = BODY_PITCH_RANGES[model];
      if (range === undefined) {
        out.push({
          rule: "aim_body_pitch",
          id,
          severity: "warning",
          detail: `No known body pitch range for ${model}`,
        });
      } else if (s.bodyPitchDeg < range.minDeg || s.bodyPitchDeg > range.maxDeg) {
        out.push({
          rule: "aim_body_pitch",
          id,
          severity: "warning",
          detail: `Body pitch ${fmt(s.bodyPitchDeg)}° is outside ${fmt(range.minDeg)}° to ${fmt(range.maxDeg)}° nose-down${range.confirmed ? "" : " (unconfirmed)"}`,
        });
      }
    }
  }
  return out;
}

/** A named node offered as a POI (TP §5): node 0 and docks excluded; island nodes can't be added. */
export interface PoiCandidate {
  nodeId: number;
  name: string;
  reachable: boolean;
}

export function poiCandidates(doc: MapDocument): PoiCandidate[] {
  const taken = new Set(doc.pois.map((p) => p.nodeId));
  const cut = new Set(islands(doc));
  return doc.nodes
    .filter((n) => n.id !== 0 && !n.dock && n.name !== null && n.name !== "" && !taken.has(n.id))
    .sort((a, b) => a.id - b.id)
    .map((n) => ({ nodeId: n.id, name: n.name as string, reachable: !cut.has(n.id) }));
}

function placeable(doc: MapDocument, nodeId: number, except: string | null): void {
  if (!doc.nodes.some((n) => n.id === nodeId))
    throw new EditRefused(`Node ${nodeId} doesn't exist`);
  if (islands(doc).includes(nodeId)) {
    throw new EditRefused("This node isn't reachable from node 0");
  }
  const other = doc.pois.find((p) => p.nodeId === nodeId && p.id !== except);
  if (other !== undefined) throw new EditRefused(`Node ${nodeId} already has POI ${other.name}`);
}

function find(doc: MapDocument, id: string): DocPoi {
  const p = doc.pois.find((x) => x.id === id);
  if (p === undefined) throw new EditRefused("That POI doesn't exist");
  return p;
}

const withPoi = (doc: MapDocument, id: string, change: (p: DocPoi) => DocPoi): MapDocument => ({
  ...doc,
  pois: doc.pois.map((p) => (p.id === id ? change(p) : p)),
});

/** A POI at a reachable node without one; named after the node, or "Node <id>" (TP §5). */
export function makePoi(doc: MapDocument, nodeId: number, id: string): MapDocument {
  placeable(doc, nodeId, null);
  const node = doc.nodes.find((n) => n.id === nodeId);
  const name =
    node?.name !== null && node?.name !== undefined && node.name !== ""
      ? node.name
      : `Node ${nodeId}`;
  return {
    ...doc,
    pois: [...doc.pois, { id, nodeId, name, sensorPlatformType: null, aim: [], tasks: {} }],
  };
}

export function movePoi(doc: MapDocument, id: string, nodeId: number): MapDocument {
  find(doc, id);
  placeable(doc, nodeId, id);
  return withPoi(doc, id, (p) => ({ ...p, nodeId }));
}

export function renamePoi(doc: MapDocument, id: string, name: string): MapDocument {
  find(doc, id);
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 200) {
    throw new EditRefused("A POI's name has 1 to 200 characters");
  }
  return withPoi(doc, id, (p) => ({ ...p, name: trimmed }));
}

export function deletePoi(doc: MapDocument, id: string): MapDocument {
  find(doc, id);
  return { ...doc, pois: doc.pois.filter((p) => p.id !== id) };
}

/** Sets a POI's aim; an empty list clears its sensor platform type too. */
export function setAim(
  doc: MapDocument,
  id: string,
  type: { id: string; major: number } | null,
  steps: AimStep[],
): MapDocument {
  find(doc, id);
  if (steps.length > MAX_AIM_STEPS)
    throw new EditRefused(`An aim has at most ${MAX_AIM_STEPS} steps`);
  if (steps.length > 0 && type === null) throw new EditRefused("Choose the kit the aim is for");
  return withPoi(doc, id, (p) =>
    // F-15d (TP §7): settings of slots no longer capturing, or of another kit, go in the same step.
    pruneTasks(
      {
        ...p,
        sensorPlatformType: steps.length === 0 ? null : type,
        aim: steps.map((s) => structuredClone(s)),
      },
      p.sensorPlatformType,
    ),
  );
}
