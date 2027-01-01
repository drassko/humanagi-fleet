import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AimStep } from "../maps/editor/document.js";
import { toLegacyAim } from "./aim.js";
import {
  compileMission,
  SHIM_GRAPHS_DIR,
  type CompileInput,
  type CompilePoi,
  type CompileSlot,
} from "./compile.js";

const RUN = "4d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a";
const MAP = "7f3a0c1d-2b4e-4f60-8a71-9c8d7e6f5a4b";

const SLOTS = new Map<string, CompileSlot>([
  [
    "thermal",
    {
      sensorTypeId: "optris.pi-thermal",
      major: 1,
      legacySensor: "thermal_camera",
      poiAction: "capture",
      runLevel: ["thermal_range"],
      thermal: true,
    },
  ],
  [
    "acoustic",
    {
      sensorTypeId: "sorama.l642v-plus",
      major: 1,
      legacySensor: "sound_imager",
      poiAction: "leak_detection",
      runLevel: [],
      thermal: false,
    },
  ],
  [
    "visual",
    {
      sensorTypeId: "luxonis.oak-camera",
      major: 1,
      legacySensor: "luxonis_camera",
      poiAction: "capture",
      session: { opens: "start", closes: "stop" },
      runLevel: [],
      thermal: false,
    },
  ],
]);

type Step = Record<string, unknown> & { action: string };
interface Mission {
  mission_id: string;
  thermal_range?: string;
  mission_steps: Step[];
}
type Sensor = Record<string, unknown> & { sensor: string };

const fixture = (site: string, file: string): URL =>
  new URL(`../../fixtures/maps/${site}/${file}`, import.meta.url);

const isSession = (s: Sensor): boolean =>
  s.sensor === "luxonis_camera" && (s["action"] === "start" || s["action"] === "stop");
const isGimbalReset = (s: Sensor): boolean => {
  const p = s["gimbal_pose"] as { pan: number; tilt: number } | undefined;
  return s.sensor === "gimbal" && p !== undefined && p.pan === 0 && p.tilt === 0;
};
const SLOT_OF: Record<string, string> = {
  thermal_camera: "thermal",
  sound_imager: "acoustic",
  luxonis_camera: "visual",
};

/**
 * A route version that should compile back to a real legacy mission: one stop
 * per navigate target, one POI per stop with its measure steps as aim steps,
 * one anchor per leg (the real missions navigate node by node).
 */
function inputFromMission(mission: Mission, graphNodes: number[]): CompileInput {
  const targets: number[] = [];
  const aims: AimStep[][] = [];
  for (const step of mission.mission_steps) {
    if (step.action === "navigate") {
      targets.push(step["target_node_id"] as number);
      aims.push([]);
    } else if (step.action === "measure" && aims.length > 0) {
      // A real measure step may hold several gimbal positions, each followed by
      // its captures; each position is one aim step.
      const aim = aims[aims.length - 1] as AimStep[];
      let current: AimStep | undefined;
      for (const s of step["sensors"] as Sensor[]) {
        if (isSession(s) || isGimbalReset(s)) continue;
        if (s.sensor === "gimbal") {
          const p = s["gimbal_pose"] as { pan: number; tilt: number };
          current = { gimbal: { panDeg: p.pan, tiltDeg: p.tilt }, capture: [] };
          aim.push(current);
        } else if (SLOT_OF[s.sensor]) {
          if (current === undefined) {
            current = { capture: [] };
            aim.push(current);
          }
          current.capture.push(SLOT_OF[s.sensor] as string);
        }
      }
    }
  }
  const end = targets[targets.length - 1] ?? 0;
  const stopTargets = targets.slice(0, -1);
  const pois = new Map<string, CompilePoi>();
  const stops = stopTargets.map((nodeId, i) => {
    const aim = aims[i] ?? [];
    if (aim.length === 0) return { nodeId, poiId: null };
    const id = `poi-${i}`;
    pois.set(id, { id, name: `asset-${i}`, nodeId, aim, tasks: {} });
    return { nodeId, poiId: id };
  });
  let prev = 0;
  const legs = [...stopTargets, end].map((to) => {
    const leg = { nodes: [prev, to], anchors: [to] };
    prev = to;
    return leg;
  });
  return {
    runId: RUN,
    missionName: "Route r1",
    robotModel: "A2-W",
    thermalRange: "150-900",
    stops,
    legs,
    versionNodeIds: new Set(graphNodes),
    pois,
    slots: SLOTS,
    robotMapId: "robot-map-1",
    registry: [{ mapId: "robot-map-1", pcdFile: "cloud.pcd", pcdDir: "/home/unitree/map/" }],
    graph: { bytes: new TextEncoder().encode("{}"), mapId: MAP, versionNumber: 9 },
  };
}

function graphNodeIds(site: string): number[] {
  const g = JSON.parse(readFileSync(fixture(site, "graph.json"), "utf8")) as {
    graph: { id: number }[];
  };
  return g.graph.map((n) => n.id);
}

/**
 * The measure entries between consecutive navigate steps, flattened: the robot
 * runs a stop's entries in order whether they sit in one measure step or
 * several, so the comparison is per stop.
 */
const measures = (m: Mission, dropSession: boolean): Sensor[][] => {
  const out: Sensor[][] = [];
  let current: Sensor[] = [];
  for (const step of m.mission_steps) {
    if (step.action === "navigate") {
      if (current.length > 0) out.push(current);
      current = [];
    } else if (step.action === "measure") {
      current.push(...(step["sensors"] as Sensor[]).filter((x) => !dropSession || !isSession(x)));
    }
  }
  if (current.length > 0) out.push(current);
  return out;
};

const navigateTargets = (m: Mission): number[] =>
  m.mission_steps.filter((s) => s.action === "navigate").map((s) => s["target_node_id"] as number);

describe("compileMission against the real legacy missions (reduced fixtures)", () => {
  it.each(["site-a", "site-c"])("%s: the same navigate targets and measure entries", (site) => {
    const real = JSON.parse(readFileSync(fixture(site, "mission.json"), "utf8")) as Mission;
    // Every target counts as present here: this test compares the step shapes;
    // the missing-node refusal has its own test below.
    const result = compileMission(
      inputFromMission(real, [...graphNodeIds(site), ...navigateTargets(real), 0]),
    );
    if (!result.ok) throw new Error(JSON.stringify(result.refusals));
    const compiled = JSON.parse(new TextDecoder().decode(result.mission.missionBytes)) as Mission;
    expect(navigateTargets(compiled)).toEqual(navigateTargets(real));
    // The session is opened only when the route captures with the visual camera
    // (F18a-D7); site C's real mission opens it without capturing, so the
    // comparison leaves session entries out.
    expect(measures(compiled, true)).toEqual(measures(real, true));
    expect(compiled.mission_steps.slice(0, 2).map((s) => s.action)).toEqual([
      "stand_up",
      "relocate",
    ]);
    expect(compiled.mission_steps.at(-1)?.action).toBe("stand_down");
  });

  it("site A opens and closes the visual session around the route", () => {
    const real = JSON.parse(readFileSync(fixture("site-a", "mission.json"), "utf8")) as Mission;
    const result = compileMission(
      inputFromMission(real, [...graphNodeIds("site-a"), ...navigateTargets(real)]),
    );
    if (!result.ok) throw new Error(JSON.stringify(result.refusals));
    const m = JSON.parse(new TextDecoder().decode(result.mission.missionBytes)) as Mission;
    const all = m.mission_steps
      .filter((s) => s.action === "measure")
      .map((s) => s["sensors"] as Sensor[]);
    expect(all[0]).toEqual([{ sensor: "luxonis_camera", action: "start" }]);
    expect(all.at(-1)).toEqual([{ sensor: "luxonis_camera", action: "stop" }]);
    expect(m.thermal_range).toBeUndefined();
  });

  it("site A's real mission targets two nodes its graph no longer has: refused", () => {
    const real = JSON.parse(readFileSync(fixture("site-a", "mission.json"), "utf8")) as Mission;
    const graph = new Set(graphNodeIds("site-a"));
    const gone = [...new Set(navigateTargets(real))].filter((n) => !graph.has(n));
    expect(gone).toHaveLength(2);
    const result = compileMission(inputFromMission(real, [...graph]));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(
      result.refusals
        .filter((r) => r.code === "node_missing")
        .map((r) => "nodeId" in r && r.nodeId)
        .sort(),
    ).toEqual(gone.sort());
  });
});

function simple(overrides: Partial<CompileInput> = {}): CompileInput {
  const pois = new Map<string, CompilePoi>([
    [
      "p1",
      {
        id: "p1",
        name: "Pump P-101",
        nodeId: 5,
        aim: [
          { bodyPitchDeg: 15, gimbal: { panDeg: 10, tiltDeg: -20 }, capture: ["thermal"] },
          { capture: ["acoustic"] },
        ],
        tasks: {
          thermal: {
            action: "capture",
            effective: {
              thermal_range: "150-900",
              emissivity: 0.9,
              transmissivity: 1,
              reflected_temp_c: 35,
              frames: 1,
              interval_ms: 6000,
            },
          },
        },
      },
    ],
  ]);
  return {
    runId: RUN,
    missionName: "North loop r3",
    robotModel: "A2-W",
    thermalRange: "0-250",
    stops: [{ nodeId: 5, poiId: "p1" }],
    legs: [
      { nodes: [2, 3, 4, 5], anchors: [4, 5] },
      { nodes: [5, 6, 0], anchors: [0] },
    ],
    versionNodeIds: new Set([0, 2, 3, 4, 5, 6]),
    pois,
    slots: SLOTS,
    robotMapId: "m1",
    registry: [{ mapId: "m1", pcdFile: "site.pcd", pcdDir: "/home/unitree/map" }],
    graph: { bytes: new TextEncoder().encode('{"graph":[]}'), mapId: MAP, versionNumber: 9 },
    ...overrides,
  };
}

describe("compileMission", () => {
  it("writes the steps in today's order with the run's settings", () => {
    const r = compileMission(simple());
    if (!r.ok) throw new Error(JSON.stringify(r.refusals));
    const m = JSON.parse(new TextDecoder().decode(r.mission.missionBytes)) as Mission;
    const graphSha = createHash("sha256").update('{"graph":[]}').digest("hex");
    expect(r.mission.graphName).toBe(`humanagi-g-7f3a0c1d-v9-${graphSha.slice(0, 12)}.json`);
    expect(r.mission.missionName).toBe(`humanagi-m-${RUN}.json`);
    expect(m.mission_id).toBe(RUN);
    expect(m.thermal_range).toBe("0-250");
    expect(m.mission_steps).toEqual([
      { action: "stand_up", required: true },
      {
        action: "relocate",
        required: true,
        map_file: "/home/unitree/map/site.pcd",
        graph_file: `${SHIM_GRAPHS_DIR}/${r.mission.graphName}`,
        init_node_id: 0,
      },
      { action: "navigate", required: true, target_node_id: 2 },
      { action: "navigate", required: true, target_node_id: 4 },
      { action: "navigate", required: true, target_node_id: 5 },
      {
        action: "measure",
        required: false,
        sensors: [
          { sensor: "body_tilt", body_pose: { pitch: 15 } },
          { sensor: "gimbal", gimbal_pose: { pan: 10, tilt: -20 } },
          {
            sensor: "thermal_camera",
            emissivity: 0.9,
            frames: 1,
            interval_ms: 6000,
            reflected_temp_C: 35,
            transmissivity: 1,
          },
          { sensor: "gimbal", gimbal_pose: { pan: 0, tilt: 0 } },
          { sensor: "body_tilt", body_pose: { pitch: 0 } },
        ],
      },
      { action: "measure", required: false, sensors: [{ sensor: "sound_imager" }] },
      { action: "navigate", required: true, target_node_id: 0 },
      { action: "stand_down", required: true },
    ]);
    expect(r.mission.sent.thermalRange).toBe("0-250");
    expect(r.mission.sent.captures.map((c) => [c.slot, c.action])).toEqual([
      ["thermal", "capture"],
      ["acoustic", "leak_detection"],
    ]);
  });

  it("is deterministic: the same input gives the same bytes", () => {
    const a = compileMission(simple());
    const b = compileMission(simple());
    expect(
      a.ok &&
        b.ok &&
        Buffer.from(a.mission.missionBytes).equals(Buffer.from(b.mission.missionBytes)),
    ).toBe(true);
  });

  it("gives every robot on a version the same graph file", () => {
    const a = compileMission(simple({ runId: "11111111-1111-4111-8111-111111111111" }));
    const b = compileMission(simple({ runId: "22222222-2222-4222-8222-222222222222" }));
    if (!a.ok || !b.ok) throw new Error("refused");
    expect(a.mission.graphName).toBe(b.mission.graphName);
    expect(a.mission.missionSha256).not.toBe(b.mission.missionSha256);
  });

  it("sends no thermal range when no stop captures with a thermal slot", () => {
    const input = simple();
    const p = input.pois.get("p1") as CompilePoi;
    (input.pois as Map<string, CompilePoi>).set("p1", {
      ...p,
      aim: [{ capture: ["acoustic"] }],
      tasks: {},
    });
    const r = compileMission(input);
    if (!r.ok) throw new Error("refused");
    expect(
      (JSON.parse(new TextDecoder().decode(r.mission.missionBytes)) as Mission).thermal_range,
    ).toBeUndefined();
  });

  it("refuses a missing stop node and a missing node 0", () => {
    const r = compileMission(simple({ versionNodeIds: new Set([2, 3, 4, 6]) }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.refusals).toEqual(
      expect.arrayContaining([
        { code: "node_missing", nodeId: 0, stop: null },
        { code: "node_missing", nodeId: 5, stop: 1 },
      ]),
    );
  });

  it("refuses when the robot does not list the map's point cloud", () => {
    const r = compileMission(simple({ registry: [] }));
    expect(!r.ok && r.refusals).toEqual([{ code: "no_point_cloud" }]);
  });

  it("lists the point cloud refusal before the node refusals (§5's check order)", () => {
    const r = compileMission(simple({ registry: [], versionNodeIds: new Set([2, 3, 4, 6]) }));
    expect(!r.ok && r.refusals[0]).toEqual({ code: "no_point_cloud" });
  });

  it("refuses a model with no aim conversion instead of dropping the captures", () => {
    const r = compileMission(simple({ robotModel: "G1" }));
    expect(!r.ok && r.refusals).toEqual([
      { code: "aim_unknown_model", poiId: "p1", poiName: "Pump P-101" },
    ]);
  });

  it("refuses a capturing slot the kit cannot capture with instead of dropping it", () => {
    const slots = new Map(SLOTS);
    slots.delete("acoustic");
    const r = compileMission(simple({ slots }));
    expect(!r.ok && r.refusals).toEqual([
      { code: "slot_unsupported", poiId: "p1", poiName: "Pump P-101", slot: "acoustic" },
    ]);
  });

  it("refuses a body pitch on a GO2-W", () => {
    const r = compileMission(simple({ robotModel: "GO2-W" }));
    expect(!r.ok && r.refusals).toEqual([
      { code: "aim_unsupported", poiId: "p1", poiName: "Pump P-101" },
    ]);
  });

  it("refuses a gimbal angle outside the legacy limits", () => {
    const input = simple();
    const p = input.pois.get("p1") as CompilePoi;
    (input.pois as Map<string, CompilePoi>).set("p1", {
      ...p,
      aim: [{ gimbal: { panDeg: 0, tiltDeg: 70 }, capture: ["thermal"] }],
    });
    const r = compileMission(input);
    expect(!r.ok && r.refusals).toEqual([
      { code: "aim_out_of_range", poiId: "p1", poiName: "Pump P-101" },
    ]);
  });
});

describe("toLegacyAim", () => {
  it("keeps the stored signs under the stated assumptions", () => {
    expect(toLegacyAim({ gimbal: { panDeg: -20, tiltDeg: -20 }, capture: [] }, "A2-W")).toEqual({
      gimbal: { pan: -20, tilt: -20 },
    });
  });
  it("names an unknown model", () => {
    expect(toLegacyAim({ capture: [] }, "X1")).toBe("aim_unknown_model");
  });
});
