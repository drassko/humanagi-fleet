// Synthetic test data (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import {
  commandBar,
  endMissionLabel,
  revisionOf,
  stopEffectLine,
  TTL_MS,
  type GateInput,
} from "./command-bar";

const SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const OTHER = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";
const operator = [{ role: "operator" as const, siteId: SITE }];
const viewer = [{ role: "viewer" as const, siteId: null }];
const ALL = [
  { verb: "dispatch", effect: "starts_run" },
  { verb: "end_mission", effect: "returns_to_mission_home" },
  { verb: "reset", effect: "clears_error" },
  { verb: "stop_request", effect: "halts_and_latches_error" },
];
const running: GateInput = {
  siteId: SITE,
  supportedCommands: ALL,
  allowedCommands: ["end_mission", "pause", "stop_request"],
  online: true,
  activity: "inspecting",
  runId: "3f000000-0000-4000-8000-000000000001",
  errorId: null,
};

const shown = (g: ReturnType<typeof commandBar>) =>
  g?.map((v) => [v.verb, v.label, v.disabledReason ?? null]);

describe("the command bar's gates (F-10 Technical Plan §5)", () => {
  it("gate 1: no bar without robots.command at the robot's site", () => {
    expect(commandBar(viewer, running)).toBeNull();
    expect(commandBar(operator, { ...running, siteId: OTHER })).toBeNull();
  });

  it("gates 2–4 for a robot that supports all verbs, running", () => {
    expect(shown(commandBar(operator, running))).toEqual([
      ["end_mission", "Return to mission home", null],
      ["reset", "Reset", "No error to reset"],
      ["stop_request", "Stop", null],
    ]);
  });

  it("gate 3: hides verbs the robot does not support, but never Stop", () => {
    const some = { ...running, supportedCommands: [{ verb: "end_mission", effect: null }] };
    expect(shown(commandBar(operator, some))).toEqual([
      ["end_mission", "End mission", null],
      ["stop_request", "Stop", null],
    ]);
    expect(shown(commandBar(operator, { ...running, supportedCommands: [] }))).toEqual([
      ["stop_request", "Stop", null],
    ]);
  });

  it("gate 3: a robot that has not reported yet keeps every verb", () => {
    const unknown = { ...running, supportedCommands: null, allowedCommands: null };
    expect(shown(commandBar(operator, unknown))).toEqual([
      ["end_mission", "End mission", null],
      ["reset", "Reset", "No error to reset"],
      ["stop_request", "Stop", null],
    ]);
  });

  it("gate 4: offline disables all but Stop, whatever the robot last allowed", () => {
    expect(shown(commandBar(operator, { ...running, online: false }))).toEqual([
      ["end_mission", "Return to mission home", "Robot offline"],
      ["reset", "Reset", "Robot offline"],
      ["stop_request", "Stop", null],
    ]);
  });

  it("gate 4: no run, a latched error, and not allowed in the state", () => {
    const idle = {
      ...running,
      runId: null,
      activity: "idle",
      allowedCommands: ["dispatch", "stop_request"],
    };
    expect(shown(commandBar(operator, idle))?.[0]).toEqual([
      "end_mission",
      "Return to mission home",
      "No mission running",
    ]);
    const error = {
      ...idle,
      activity: "error",
      errorId: "e-1",
      allowedCommands: ["reset", "stop_request"],
    };
    expect(shown(commandBar(operator, error))?.[1]).toEqual(["reset", "Reset", null]);
    const paused = { ...running, activity: "paused", allowedCommands: ["resume", "stop_request"] };
    expect(shown(commandBar(operator, paused))?.[0]).toEqual([
      "end_mission",
      "Return to mission home",
      "Not allowed while paused",
    ]);
  });

  it("labels, effect lines, revisions and lifetimes", () => {
    expect(endMissionLabel(null)).toBe("End mission");
    expect(endMissionLabel([{ verb: "end_mission", effect: "something_new" }])).toBe("End mission");
    expect(stopEffectLine("Q-07", ALL)).toBe("Q-07 will hold an error until someone resets it.");
    expect(stopEffectLine("Q-07", null)).toBeUndefined();
    expect(revisionOf("end_mission", running)).toBe(running.runId);
    expect(revisionOf("reset", { runId: null, errorId: "e-1" })).toBe("e-1");
    expect(revisionOf("stop_request", running)).toBeUndefined();
    expect(TTL_MS).toEqual({ end_mission: 10_000, reset: 10_000, stop_request: 30_000 });
  });
});
