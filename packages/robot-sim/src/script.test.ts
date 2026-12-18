// Scripted dev fleet (F-43): the script parser, the step runner (fake timers)
// and the action preconditions against a SimRobot with no server. Synthetic
// data only (CLAUDE.md §5.2).
import { afterEach, describe, expect, it, vi } from "vitest";
import { Activity, ErrorReason, EventType, LinkType, MissionResult } from "@humanagi/proto";
import type { SimRobot } from "./robot.js";
import { applyAction, parseAction, parseScript, runScript } from "./script.js";
import { newRobot } from "./test/helpers.js";

const M = "example-mission.json";

describe("parseScript", () => {
  it("accepts a valid script and reads each action's parameters", () => {
    const script = parseScript(
      {
        repeat: true,
        steps: [
          { afterS: 5, do: "run" },
          { afterS: 10, do: "error", reason: "position_lost", message: "Lost (synthetic)" },
          { afterS: 10, do: "battery", percent: 12, charging: true },
          { afterS: 0, do: "link", link: "cellular_4g", signal: 40 },
          { afterS: 1, do: "offline", forS: 30 },
          { afterS: 1, do: "activity", activity: "charging" },
          { afterS: 1, do: "maintenance" },
        ],
      },
      "SIM-13",
    );
    expect(script.repeat).toBe(true);
    expect(script.steps.map((s) => s.action)).toEqual([
      { type: "run" },
      { type: "error", reason: "position_lost", message: "Lost (synthetic)" },
      { type: "battery", percent: 12, charging: true },
      { type: "link", link: "cellular_4g", signal: 40 },
      { type: "offline", forS: 30 },
      { type: "activity", activity: "charging" },
      { type: "maintenance", reason: "Maintenance (synthetic)" },
    ]);
  });

  it.each([
    [{ steps: [{ afterS: 1, do: "dance" }] }, /SIM-13: script step 1: unknown action dance/],
    [{ steps: [{ afterS: -1, do: "run" }] }, /SIM-13: script step 1: afterS/],
    [
      {
        steps: [
          { afterS: 1, do: "run" },
          { afterS: 1, do: "error", reason: "x" },
        ],
      },
      /SIM-13: script step 2: unknown error reason x/,
    ],
    [{ steps: [{ afterS: 1, do: "link", link: "lora", signal: 5 }] }, /step 1: link needs a type/],
    [{ steps: [] }, /SIM-13: script needs at least one step/],
    [{ repeat: true, steps: [{ afterS: 0, do: "run" }] }, /cycle longer than 0 s/],
    [{ steps: [{ afterS: 1, do: "battery", percent: 120 }] }, /percent from 0 to 100/],
  ])("refuses %j", (raw, message) => {
    expect(() => parseScript(raw, "SIM-13")).toThrow(message);
  });
});

describe("runScript", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const script = (repeat: boolean) =>
    parseScript(
      {
        repeat,
        steps: [
          { afterS: 1, do: "run" },
          { afterS: 2, do: "pause" },
        ],
      },
      "T",
    );

  it("fires each step at its offset and loops when it repeats", () => {
    vi.useFakeTimers();
    const fired: string[] = [];
    runScript(script(true), { apply: (a) => fired.push(a.type), log: () => undefined });
    vi.advanceTimersByTime(999);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual(["run"]);
    vi.advanceTimersByTime(2_000);
    expect(fired).toEqual(["run", "pause"]);
    vi.advanceTimersByTime(3_000);
    expect(fired).toEqual(["run", "pause", "run", "pause"]);
  });

  it("ends after the last step when it does not repeat", () => {
    vi.useFakeTimers();
    const fired: string[] = [];
    runScript(script(false), { apply: (a) => fired.push(a.type), log: () => undefined });
    vi.advanceTimersByTime(60_000);
    expect(fired).toEqual(["run", "pause"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs and skips a step that does not fit, and runs the next one", () => {
    vi.useFakeTimers();
    const log: string[] = [];
    const steps: [number, boolean][] = [];
    runScript(script(false), {
      apply: (a) => {
        if (a.type === "run") throw new Error("run needs idle (now error)");
      },
      log: (m) => log.push(m),
      onStep: (i, _a, applied) => steps.push([i, applied]),
    });
    vi.advanceTimersByTime(3_000);
    expect(log).toEqual(["step 1 (run) skipped: run needs idle (now error)"]);
    expect(steps).toEqual([
      [0, false],
      [1, true],
    ]);
  });

  it("stop() cancels the pending step, and setEnabled does nothing afterwards", () => {
    vi.useFakeTimers();
    const fired: string[] = [];
    const handle = runScript(script(true), {
      apply: (a) => fired.push(a.type),
      log: () => undefined,
    });
    handle.stop();
    handle.setEnabled(true);
    vi.advanceTimersByTime(60_000);
    expect(fired).toEqual([]);
    expect(handle.enabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("setEnabled(false) stops, setEnabled(true) restarts from step 1, twice leaves one chain", () => {
    vi.useFakeTimers();
    const fired: string[] = [];
    const handle = runScript(script(true), {
      apply: (a) => fired.push(a.type),
      log: () => undefined,
    });
    vi.advanceTimersByTime(1_000);
    expect(fired).toEqual(["run"]);
    handle.setEnabled(false);
    expect(handle.enabled).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(fired).toEqual(["run"]);
    handle.setEnabled(true);
    handle.setEnabled(true);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(fired).toEqual(["run", "run"]);
    vi.advanceTimersByTime(2_000);
    expect(fired).toEqual(["run", "run", "pause"]);
  });
});

describe("applyAction preconditions (a SimRobot without a server)", () => {
  let robot: SimRobot | undefined;
  afterEach(async () => {
    await robot?.stop();
    robot = undefined;
  });

  /** A robot that is never connected; long phases so a run stays where it is put. */
  function offline(opts: Parameters<typeof newRobot>[1] = {}): SimRobot {
    robot = newRobot(1, { waypointMs: 60_000, captureMs: 60_000, ...opts });
    return robot;
  }
  const act = (r: SimRobot, a: Record<string, unknown>) =>
    applyAction(r, parseAction(a, "test"), M);
  // Events wait in the robot's buffer while it has no stream (the transcript
  // stays empty), so the test reads the buffer's unsent events.
  const events = (r: SimRobot): EventType[] =>
    (r as unknown as { events: { pending(): { event: { type: EventType } }[] } }).events
      .pending()
      .map((b) => b.event.type);

  it("run: only from idle", () => {
    const r = offline();
    act(r, { do: "run" });
    expect(r.state.activity).toBe(Activity.ACTIVITY_NAVIGATING);
    expect(() => act(r, { do: "run" })).toThrow(/run needs idle \(now navigating\)/);
  });

  it("pause and resume: only a running run, then only paused", () => {
    const r = offline();
    expect(() => act(r, { do: "pause" })).toThrow(/pause needs a running run/);
    expect(() => act(r, { do: "resume" })).toThrow(/resume needs paused \(now idle\)/);
    act(r, { do: "run" });
    act(r, { do: "pause" });
    expect(r.state.activity).toBe(Activity.ACTIVITY_PAUSED);
    expect(() => act(r, { do: "pause" })).toThrow(/pause needs a running run/);
    act(r, { do: "resume" });
    expect(r.state.activity).toBe(Activity.ACTIVITY_NAVIGATING);
  });

  it("error during a run ends the run first (MISSION_FINISHED, CANCELLED, onRunEnded), then clear leaves it idle", () => {
    const ended: MissionResult[] = [];
    const r = offline({ onRunEnded: (result) => ended.push(result) });
    act(r, { do: "run" });
    const runId = r.state.runId;
    act(r, { do: "error", reason: "position_lost", message: "Lost (synthetic)" });
    expect(r.state).toMatchObject({
      activity: Activity.ACTIVITY_ERROR,
      errorReason: ErrorReason.ERROR_REASON_POSITION_LOST,
      missionResult: MissionResult.MISSION_RESULT_CANCELLED,
      runId,
    });
    expect(ended).toEqual([MissionResult.MISSION_RESULT_CANCELLED]);
    expect(events(r)).toEqual([
      EventType.EVENT_TYPE_MISSION_STARTED,
      EventType.EVENT_TYPE_MISSION_FINISHED,
      EventType.EVENT_TYPE_ERROR_RAISED,
    ]);
    expect(() => act(r, { do: "error", reason: "other" })).toThrow(/already in error/);
    expect(() => act(r, { do: "run" })).toThrow(/run needs idle \(now error\)/);
    expect(() => act(r, { do: "pause" })).toThrow(/pause needs a running run \(now error\)/);
    expect(() => act(r, { do: "activity", activity: "idle" })).toThrow(/now error/);
    expect(() => act(r, { do: "maintenance" })).toThrow(/now error/);
    act(r, { do: "clear" });
    expect(r.state).toMatchObject({ activity: Activity.ACTIVITY_IDLE, errorId: "" });
    expect(events(r).at(-1)).toBe(EventType.EVENT_TYPE_ERROR_CLEARED);
    expect(() => act(r, { do: "clear" })).toThrow(/clear needs error \(now idle\)/);
    // The robot can run again.
    act(r, { do: "run" });
    expect(r.state.runId).not.toBe(runId);
  });

  it("maintenance: only without a run; maintenance-end only in maintenance", () => {
    const r = offline();
    expect(() => act(r, { do: "maintenance-end" })).toThrow(/needs maintenance \(now idle\)/);
    act(r, { do: "activity", activity: "charging" });
    act(r, { do: "maintenance", reason: "Arm (synthetic)" });
    expect(r.state.activity).toBe(Activity.ACTIVITY_MAINTENANCE);
    expect(() => act(r, { do: "activity", activity: "idle" })).toThrow(/now maintenance/);
    act(r, { do: "maintenance-end" });
    expect(r.state.activity).toBe(Activity.ACTIVITY_CHARGING);
    act(r, { do: "activity", activity: "idle" });
    act(r, { do: "run" });
    expect(() => act(r, { do: "maintenance" })).toThrow(/without a run \(now navigating\)/);
    expect(() => act(r, { do: "activity", activity: "idle" })).toThrow(/without a run/);
  });

  it("battery and link: always, read back through report", () => {
    const r = offline();
    act(r, { do: "battery", percent: 9, charging: true });
    act(r, { do: "link", link: "cellular_5g", signal: 25 });
    expect(r.report).toEqual({
      battery: 9,
      charging: true,
      link: { type: LinkType.LINK_TYPE_CELLULAR_5G, signalPercent: 25 },
      online: false,
    });
  });

  // offline on a connected robot (allowed, and extending a hold) is covered over
  // a real link in offline.test.ts.
  it("offline: refused on a robot that is not started", () => {
    const r = offline();
    expect(() => act(r, { do: "offline", forS: 5 })).toThrow(/not started/);
  });

  it("a refused action changes nothing", () => {
    const r = offline();
    const before = { ...r.state };
    expect(() => act(r, { do: "clear" })).toThrow();
    expect(() => act(r, { do: "resume" })).toThrow();
    expect(() => act(r, { do: "maintenance-end" })).toThrow();
    expect(r.state).toEqual(before);
  });
});
