// Synthetic test data (CLAUDE.md §5.2): a legacy mission shaped as F-18a's compiler writes it
// (protocol content, no physics); the session actions come from the launch descriptors.
import { describe, expect, it } from "vitest";
import { Activity } from "@humanagi/proto";
import { capturesWith } from "./legacy-sensors.js";
import { MissionUploads } from "./mission-uploads.js";
import { initialState, isRunning, startRun, stepRun } from "./nav.js";
import { missionFile } from "./robot.js";
import type { ScriptUploads } from "./script.js";

const mission = {
  mission_steps: [
    { action: "stand_up", required: true },
    {
      action: "relocate",
      required: true,
      graph_file: "/home/unitree/graphs/humanagi-g-1.json",
      init_node_id: 0,
    },
    // Session open, then a first stop on the start node (no navigate of its own).
    { action: "measure", sensors: [{ sensor: "luxonis_camera", action: "start" }] },
    { action: "measure", sensors: [{ sensor: "thermal_camera", emissivity: 0.95 }] },
    { action: "navigate", target_node_id: 5 }, // an anchor
    { action: "navigate", target_node_id: 7 }, // a stop: a gimbal aim, then a move only
    {
      action: "measure",
      sensors: [
        { sensor: "gimbal", gimbal_pose: { pan: 30, tilt: 0 } },
        { sensor: "thermal_camera" },
      ],
    },
    { action: "measure", sensors: [{ sensor: "body_tilt", body_pose: { pitch: 0 } }] },
    { action: "navigate", target_node_id: 9 }, // a stop with the visual camera
    { action: "measure", sensors: [{ sensor: "luxonis_camera", action: "capture" }] },
    { action: "navigate", target_node_id: 0 }, // the end leg, then session close
    { action: "measure", sensors: [{ sensor: "luxonis_camera", action: "stop" }] },
    { action: "stand_down", required: true },
  ],
};

describe("capturesWith (F-18b §8)", () => {
  it("captures with sensors, never with moves or session actions from the descriptors", () => {
    expect(capturesWith({ sensor: "thermal_camera" })).toBe(true);
    expect(capturesWith({ sensor: "luxonis_camera", action: "capture" })).toBe(true);
    expect(capturesWith({ sensor: "luxonis_camera", action: "start" })).toBe(false);
    expect(capturesWith({ sensor: "luxonis_camera", action: "stop" })).toBe(false);
    expect(capturesWith({ sensor: "gimbal" })).toBe(false);
    expect(capturesWith({ sensor: "body_tilt" })).toBe(false);
    expect(capturesWith({})).toBe(false);
  });
});

describe("a dispatched legacy mission's captures (F-18b §8)", () => {
  const file = missionFile({ name: "humanagi-m-1.json", content: JSON.stringify(mission) });

  it("counts one capture per stop measure, at the navigate before it or the start node", () => {
    expect(file.nodes).toEqual([5, 7, 9, 0]);
    expect(file.captures).toEqual([0, 1, 1, 0]);
    expect(file.startCaptures).toBe(1);
    expect(file.startNode).toBe(0);
    expect(file.graphFile).toBe("humanagi-g-1.json");
    expect(file.steps).toEqual({ total: 13, navigateAt: [4, 5, 8, 10] });
  });

  it("walks the run: captures only at the stops, never at the anchor or the end", () => {
    let state = startRun(initialState(), file, "run-1", false);
    const at: number[] = [];
    for (let i = 0; i < 20 && isRunning(state); i++) {
      const step = stepRun(state);
      for (const e of step.events) for (const c of e.captures ?? []) at.push(c.node);
      state = step.state;
    }
    expect(state.activity).toBe(Activity.ACTIVITY_IDLE);
    expect(at).toEqual([0, 7, 9]);
  });

  it("keeps a mission without measure steps capturing at every navigate, as before", () => {
    const plain = missionFile({
      name: "m.json",
      content: JSON.stringify({ steps: [{ action: "navigate", node: 1 }] }),
    });
    expect(plain.captures).toBeUndefined();
  });
});

describe("MissionUploads (F-18b §8)", () => {
  it("uploads each capture on the camera's slot, and finishes a run with entries", () => {
    const calls: unknown[] = [];
    const statuses = new Map<string, { final: boolean }>();
    const uploads = {
      slot: "visual",
      uploader: {
        capture: (runId: string, c: { slot: string; output: string; poi?: string | null }) => {
          calls.push(["capture", runId, c.slot, c.output, c.poi]);
          statuses.set(runId, { final: false });
          return "capture-1";
        },
        finish: (runId: string) => calls.push(["finish", runId]),
        status: (runId: string) => statuses.get(runId),
      },
    } as unknown as ScriptUploads;
    const m = new MissionUploads(uploads);
    m.captured("run-1", [{ poiRef: "node:g:7" }, { poiRef: "node:g:9" }]);
    m.closed("run-1");
    m.closed("run-without-entries");
    expect(calls).toEqual([
      ["capture", "run-1", "visual", "image", "node:g:7"],
      ["capture", "run-1", "visual", "image", "node:g:9"],
      ["finish", "run-1"],
    ]);
  });
});
