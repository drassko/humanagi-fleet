/**
 * Compiling a route version into today's robot mission file (F-18a design §3,
 * F18a-D4 to D7, D10, D13, D14). Pure and deterministic: the same inputs give
 * the same bytes. `api` gathers the inputs (legs and anchors on the current map
 * version, its POIs, the robot's registry, the slots' sensor types) and signs
 * the result; nothing here touches a database.
 */
import { createHash } from "node:crypto";
import type { AimStep } from "../maps/editor/document.js";
import { toLegacyAim } from "./aim.js";
import { legacyNames } from "./legacy.js";

/** The shim's graph folder: fixed, because the platform signs paths into it (§8). */
export const SHIM_GRAPHS_DIR = "/var/lib/humanagi-graphs";

/** A published POI on the current map version (F-15b, F-15d). */
export interface CompilePoi {
  id: string;
  name: string;
  nodeId: number;
  aim: AimStep[];
  /** Per capturing slot: the action and effective settings (empty before F-15d). */
  tasks: Readonly<Record<string, { action: string; effective: Record<string, unknown> }>>;
}

/** A slot of the robot's sensor kit, with what the mission file needs of its type. */
export interface CompileSlot {
  sensorTypeId: string;
  major: number;
  /** The legacy sensor name (`packages/sensor-schema/legacy-bindings.json`). */
  legacySensor: string;
  /** The single POI action (ADR-0061). */
  poiAction: string;
  /** Run actions opening and closing this type's session (descriptor `session.role`). */
  session?: { opens: string; closes: string };
  /** Run-level parameters, never sent per capture (`RUN_LEVEL_PARAMS`). */
  runLevel: readonly string[];
  /** This slot's type takes the run's thermal range. */
  thermal: boolean;
}

export interface RegistryEntry {
  mapId: string;
  pcdFile: string;
  pcdDir: string;
}

export interface CompileInput {
  runId: string;
  /** "North loop r3". */
  missionName: string;
  robotModel: string;
  thermalRange: string | null;
  /** The route version's stops in order; `poiId` null for a plain node stop. */
  stops: readonly { nodeId: number; poiId: string | null }[];
  /** One leg per stop, then the end leg; anchors computed on the current version. */
  legs: readonly { nodes: readonly number[]; anchors: readonly number[] }[];
  /** Node IDs present in the current map version. */
  versionNodeIds: ReadonlySet<number>;
  pois: ReadonlyMap<string, CompilePoi>;
  slots: ReadonlyMap<string, CompileSlot>;
  /** The Map's robot map ID (graph header `map_id`). */
  robotMapId: string;
  registry: readonly RegistryEntry[];
  /** The delivered graph file (generated with the version's reserved window). */
  graph: { bytes: Uint8Array; mapId: string; versionNumber: number };
}

export type CompileRefusal =
  | { code: "node_missing"; nodeId: number; stop: number | null }
  | { code: "no_point_cloud" }
  | { code: "aim_out_of_range" | "aim_unsupported"; poiId: string; poiName: string }
  // The robot model has no aim conversion row: no aim step can be sent (never dropped silently).
  | { code: "aim_unknown_model"; poiId: string; poiName: string }
  // A capturing slot the robot's kit cannot capture with in the legacy format (CLAUDE.md rule 6).
  | { code: "slot_unsupported"; poiId: string; poiName: string; slot: string };

export interface SentCapture {
  stop: number;
  poiId: string;
  step: number;
  slot: string;
  action: string;
  values: Record<string, unknown>;
}

export interface CompiledMission {
  missionBytes: Uint8Array;
  missionName: string;
  missionSha256: string;
  graphName: string;
  graphSha256: string;
  /** What was sent, per stop, aim step and slot ("record the tasks a run used"). */
  sent: { captures: SentCapture[]; thermalRange: string | null };
}

export type CompileResult =
  { ok: true; mission: CompiledMission } | { ok: false; refusals: CompileRefusal[] };

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Step = { [k: string]: Json };

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const measure = (sensors: Step[]): Step => ({ action: "measure", required: false, sensors });

/** The settings a capture sends: effective values minus run-level ones, in legacy names. */
function captureValues(
  slot: CompileSlot,
  task: CompilePoi["tasks"][string] | undefined,
): Record<string, Json> {
  if (task === undefined) return {};
  const names = legacyNames(slot.sensorTypeId, slot.major).params;
  const out: Record<string, Json> = {};
  for (const key of Object.keys(task.effective).sort()) {
    const value = task.effective[key];
    // An omitted parameter resets to the robot's default; null means "the
    // camera's own" (reflected temperature), which the robot takes by omission.
    if (slot.runLevel.includes(key) || value === null || value === undefined) continue;
    out[names[key] ?? key] = value as Json;
  }
  return out;
}

/** Compiles one route version on one map version for one robot. */
export function compileMission(input: CompileInput): CompileResult {
  const refusals: CompileRefusal[] = [];
  const seenMissing = new Set<number>();
  const missing = (nodeId: number, stop: number | null): void => {
    if (input.versionNodeIds.has(nodeId) || seenMissing.has(nodeId)) return;
    seenMissing.add(nodeId);
    refusals.push({ code: "node_missing", nodeId, stop });
  };

  // §5's order: the point cloud (check 9) before the nodes (check 10).
  const cloud = input.registry.find((e) => e.mapId === input.robotMapId);
  if (cloud === undefined) refusals.push({ code: "no_point_cloud" });

  // relocate at node 0, the recovery home (F18a-D14).
  missing(0, null);
  input.stops.forEach((s, i) => missing(s.nodeId, i + 1));
  for (const leg of input.legs) for (const n of leg.nodes) missing(n, null);

  const graphSha256 = sha256Hex(input.graph.bytes);
  const graphName = `humanagi-g-${input.graph.mapId.replace(/-/g, "").slice(0, 8)}-v${input.graph.versionNumber}-${graphSha256.slice(0, 12)}.json`;

  // Which slots the route captures with, for the session and the thermal range.
  const captured = new Set<string>();
  for (const s of input.stops) {
    const poi = s.poiId === null ? undefined : input.pois.get(s.poiId);
    for (const step of poi?.aim ?? []) for (const slot of step.capture) captured.add(slot);
  }
  const sessions = [...captured]
    .sort()
    .map((name) => ({ name, slot: input.slots.get(name) }))
    .filter(
      (
        x,
      ): x is {
        name: string;
        slot: CompileSlot & { session: { opens: string; closes: string } };
      } => x.slot?.session !== undefined,
    );
  const thermalUsed = [...captured].some((name) => input.slots.get(name)?.thermal === true);

  const steps: Step[] = [{ action: "stand_up", required: true }];
  steps.push({
    action: "relocate",
    required: true,
    map_file: cloud === undefined ? "" : `${cloud.pcdDir.replace(/\/+$/, "")}/${cloud.pcdFile}`,
    graph_file: `${SHIM_GRAPHS_DIR}/${graphName}`,
    init_node_id: 0,
  });
  const sessionEntry = (slot: CompileSlot, action: string): Step => ({
    sensor: slot.legacySensor,
    action,
  });
  if (sessions.length > 0)
    steps.push(measure(sessions.map((s) => sessionEntry(s.slot, s.slot.session.opens))));

  // The route starts at its start node; the robot relocated at node 0, so it is
  // sent there first when they differ (anchors never name a leg's first node).
  const start = input.legs[0]?.nodes[0];
  if (start !== undefined && start !== 0) {
    steps.push({ action: "navigate", required: true, target_node_id: start });
  }

  const captures: SentCapture[] = [];
  input.legs.forEach((leg, legIndex) => {
    for (const anchor of leg.anchors) {
      steps.push({ action: "navigate", required: true, target_node_id: anchor });
    }
    const stop = input.stops[legIndex];
    const poi = stop?.poiId == null ? undefined : input.pois.get(stop.poiId);
    if (poi === undefined) return;
    let tilted = false;
    let gimbalMoved = false;
    const lastTilt = poi.aim.findLastIndex((s) => (s.bodyPitchDeg ?? 0) !== 0);
    const lastGimbal = poi.aim.findLastIndex((s) => s.gimbal !== undefined);
    poi.aim.forEach((aimStep, stepIndex) => {
      const legacy = toLegacyAim(aimStep, input.robotModel);
      if (typeof legacy === "string") {
        if (!refusals.some((r) => "poiId" in r && r.poiId === poi.id)) {
          refusals.push({ code: legacy, poiId: poi.id, poiName: poi.name });
        }
        return;
      }
      const sensors: Step[] = [];
      if (legacy.pitch !== undefined) {
        sensors.push({ sensor: "body_tilt", body_pose: { pitch: legacy.pitch } });
        tilted = true;
      }
      if (legacy.gimbal !== undefined) {
        sensors.push({
          sensor: "gimbal",
          gimbal_pose: { pan: legacy.gimbal.pan, tilt: legacy.gimbal.tilt },
        });
        gimbalMoved = true;
      }
      for (const slotName of aimStep.capture) {
        const slot = input.slots.get(slotName);
        if (slot === undefined) {
          if (!refusals.some((r) => r.code === "slot_unsupported" && r.slot === slotName)) {
            refusals.push({
              code: "slot_unsupported",
              poiId: poi.id,
              poiName: poi.name,
              slot: slotName,
            });
          }
          continue;
        }
        const task = poi.tasks[slotName];
        const values = captureValues(slot, task);
        const action = task?.action ?? slot.poiAction;
        const entry: Step = { sensor: slot.legacySensor };
        if (legacyNames(slot.sensorTypeId, slot.major).withAction) entry["action"] = action;
        Object.assign(entry, values);
        sensors.push(entry);
        captures.push({
          stop: legIndex + 1,
          poiId: poi.id,
          step: stepIndex,
          slot: slotName,
          action,
          values,
        });
      }
      if (stepIndex === lastGimbal && gimbalMoved) {
        sensors.push({ sensor: "gimbal", gimbal_pose: { pan: 0, tilt: 0 } });
      }
      if (stepIndex === lastTilt && tilted) {
        sensors.push({ sensor: "body_tilt", body_pose: { pitch: 0 } });
      }
      if (sensors.length > 0) steps.push(measure(sensors));
    });
  });

  if (sessions.length > 0)
    steps.push(measure(sessions.map((s) => sessionEntry(s.slot, s.slot.session.closes))));
  steps.push({ action: "stand_down", required: true });

  if (refusals.length > 0) return { ok: false, refusals };

  const thermalRange = thermalUsed ? input.thermalRange : null;
  const mission: Step = { mission_id: input.runId, mission_name: input.missionName };
  if (thermalRange !== null) mission["thermal_range"] = thermalRange;
  mission["mission_steps"] = steps;
  const missionBytes = new TextEncoder().encode(`${JSON.stringify(mission, null, 2)}\n`);
  return {
    ok: true,
    mission: {
      missionBytes,
      missionName: `humanagi-m-${input.runId}.json`,
      missionSha256: sha256Hex(missionBytes),
      graphName,
      graphSha256,
      sent: { captures, thermalRange },
    },
  };
}
