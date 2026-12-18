// Every cell of the simulated nav stack's state × verb table (F-06, item 24).
import { describe, expect, it } from "vitest";
import { Activity, EventType, MissionResult, RejectReason, type Command } from "@humanagi/proto";
import {
  INVENTORY_LIMIT,
  applyCommand,
  initialState,
  listedMissions,
  stepRun,
  type NavState,
} from "./nav.js";
import { missionFile } from "./robot.js";

const FILE_CONTENT = JSON.stringify({
  steps: [
    { action: "navigate", node: 1 },
    { action: "navigate", node: 2 },
  ],
});
const FILE = missionFile({ name: "m.json", content: FILE_CONTENT });
const ctx = { inventory: new Map([[FILE.name, FILE]]), newId: () => "new-error-id" };
const RUN = "run-1";

const state = (activity: Activity, extra: Partial<NavState> = {}): NavState => ({
  ...initialState(activity === Activity.ACTIVITY_GUIDING ? "guide" : "inspection"),
  activity,
  resumeTo: activity === Activity.ACTIVITY_PAUSED ? Activity.ACTIVITY_NAVIGATING : activity,
  runId: [
    Activity.ACTIVITY_NAVIGATING,
    Activity.ACTIVITY_INSPECTING,
    Activity.ACTIVITY_GUIDING,
    Activity.ACTIVITY_PAUSED,
  ].includes(activity)
    ? RUN
    : "",
  mission: FILE.name,
  nodes: FILE.nodes,
  errorId: activity === Activity.ACTIVITY_ERROR ? "err-1" : "",
  ...extra,
});

const verbs: Record<string, (s: NavState) => Command> = {
  dispatch: () => ({
    commandId: "c",
    issuedAt: new Date(),
    ttlMs: 30_000,
    revision: FILE.sha256Hex,
    dispatch: { runId: "run-2", robotMissionName: FILE.name },
  }),
  pause: (s) => ({
    commandId: "c",
    issuedAt: new Date(),
    ttlMs: 10_000,
    revision: s.runId,
    pause: {},
  }),
  resume: (s) => ({
    commandId: "c",
    issuedAt: new Date(),
    ttlMs: 10_000,
    revision: s.runId,
    resume: {},
  }),
  skip_poi: (s) => ({
    commandId: "c",
    issuedAt: new Date(),
    ttlMs: 10_000,
    revision: s.runId,
    skipPoi: { poiId: "p", reason: "closed" },
  }),
  end_mission: (s) => ({
    commandId: "c",
    issuedAt: new Date(),
    ttlMs: 10_000,
    revision: s.runId,
    endMission: {},
  }),
  stop_request: () => ({
    commandId: "c",
    issuedAt: new Date(),
    ttlMs: 10_000,
    revision: "",
    stopRequest: { reason: "r" },
  }),
  reset: (s) => ({
    commandId: "c",
    issuedAt: new Date(),
    ttlMs: 10_000,
    revision: s.errorId,
    reset: { confirmedByPersonId: "p", confirmedAt: new Date() },
  }),
};

type Cell =
  { accept: false } | { accept: true; activity: Activity; complete: "now" | "run_end" | "idle" };
const NO: Cell = { accept: false };
const A = Activity;
const ok = (activity: Activity, complete: "now" | "run_end" | "idle" = "now"): Cell => ({
  accept: true,
  activity,
  complete,
});

// The table of the F-06 design, item 24 (columns in the verb order above).
const TABLE: [Activity, Cell[]][] = [
  [
    A.ACTIVITY_IDLE,
    [ok(A.ACTIVITY_NAVIGATING, "run_end"), NO, NO, NO, NO, ok(A.ACTIVITY_ERROR), NO],
  ],
  [
    A.ACTIVITY_NAVIGATING,
    [
      NO,
      ok(A.ACTIVITY_PAUSED),
      NO,
      ok(A.ACTIVITY_NAVIGATING),
      ok(A.ACTIVITY_NAVIGATING, "idle"),
      ok(A.ACTIVITY_ERROR),
      NO,
    ],
  ],
  [
    A.ACTIVITY_INSPECTING,
    [
      NO,
      ok(A.ACTIVITY_PAUSED),
      NO,
      ok(A.ACTIVITY_NAVIGATING),
      ok(A.ACTIVITY_NAVIGATING, "idle"),
      ok(A.ACTIVITY_ERROR),
      NO,
    ],
  ],
  [
    A.ACTIVITY_PAUSED,
    [
      NO,
      NO,
      ok(A.ACTIVITY_NAVIGATING),
      NO,
      ok(A.ACTIVITY_NAVIGATING, "idle"),
      ok(A.ACTIVITY_ERROR),
      NO,
    ],
  ],
  [A.ACTIVITY_ERROR, [NO, NO, NO, NO, NO, ok(A.ACTIVITY_ERROR), ok(A.ACTIVITY_IDLE)]],
  [A.ACTIVITY_CHARGING, [NO, NO, NO, NO, NO, ok(A.ACTIVITY_ERROR), NO]],
  // F-10: a guide robot's run, which runs like a run in NAVIGATING.
  [
    A.ACTIVITY_GUIDING,
    [
      NO,
      ok(A.ACTIVITY_PAUSED),
      NO,
      ok(A.ACTIVITY_GUIDING),
      ok(A.ACTIVITY_NAVIGATING, "idle"),
      ok(A.ACTIVITY_ERROR),
      NO,
    ],
  ],
  [A.ACTIVITY_MAINTENANCE, [NO, NO, NO, NO, NO, ok(A.ACTIVITY_ERROR), NO]],
];

describe("nav state × verb table", () => {
  const cases = TABLE.flatMap(([activity, cells]) =>
    Object.keys(verbs).map((verb, i) => ({
      name: `${Activity[activity]} × ${verb}`,
      activity,
      verb,
      cell: cells[i] ?? NO,
    })),
  );
  it.each(cases)("$name", ({ activity, verb, cell }) => {
    const before = state(activity);
    const t = applyCommand(before, verbs[verb]?.(before) as Command, ctx);
    if (!cell.accept) {
      expect(t.outcome).toMatchObject({
        kind: "rejected",
        reason: RejectReason.REJECT_REASON_NOT_ALLOWED_IN_STATE,
      });
      expect(t.state).toBe(before);
      return;
    }
    expect(t.outcome).toEqual({ kind: "accepted", complete: cell.complete });
    expect(t.state.activity).toBe(cell.activity);
  });
});

describe("nav details", () => {
  it("a stop during a run cancels the run, then latches a new error", () => {
    const t = applyCommand(
      state(A.ACTIVITY_NAVIGATING),
      verbs["stop_request"]?.(state(A.ACTIVITY_IDLE)) as Command,
      ctx,
    );
    expect(t.runEnded).toBe(MissionResult.MISSION_RESULT_CANCELLED);
    expect(t.events.map((e) => e.type)).toEqual([
      EventType.EVENT_TYPE_MISSION_FINISHED,
      EventType.EVENT_TYPE_ERROR_RAISED,
    ]);
    expect(t.state.errorId).toBe("new-error-id");
  });

  it("a stop while in ERROR leaves the error unchanged", () => {
    const before = state(A.ACTIVITY_ERROR);
    const t = applyCommand(before, verbs["stop_request"]?.(before) as Command, ctx);
    expect(t.state.errorId).toBe("err-1");
    expect(t.events).toEqual([]);
  });

  it("a reset naming another error is REVISION_MISMATCH", () => {
    const before = state(A.ACTIVITY_ERROR);
    const t = applyCommand(
      before,
      { ...(verbs["reset"]?.(before) as Command), revision: "other" },
      ctx,
    );
    expect(t.outcome).toMatchObject({
      kind: "rejected",
      reason: RejectReason.REJECT_REASON_REVISION_MISMATCH,
    });
  });

  it("run-scoped verbs check the run_id", () => {
    const before = state(A.ACTIVITY_NAVIGATING);
    const t = applyCommand(
      before,
      { ...(verbs["pause"]?.(before) as Command), revision: "run-0" },
      ctx,
    );
    expect(t.outcome).toMatchObject({
      kind: "rejected",
      reason: RejectReason.REJECT_REASON_REVISION_MISMATCH,
    });
  });

  it("lists the first 200 mission files by name, and refuses a dispatch of one beyond them", () => {
    const many = new Map(
      Array.from({ length: INVENTORY_LIMIT + 1 }, (_, i) => {
        // Inserted in reverse name order, so insertion order and name order differ.
        const f = missionFile({
          name: `m${String(INVENTORY_LIMIT - i).padStart(3, "0")}.json`,
          content: FILE_CONTENT,
        });
        return [f.name, f] as const;
      }),
    );
    const listed = listedMissions(many).map((f) => f.name);
    expect(listed).toHaveLength(INVENTORY_LIMIT);
    expect(listed[0]).toBe("m000.json");
    expect(listed.at(-1)).toBe("m199.json");
    const idle = state(A.ACTIVITY_IDLE);
    const dispatch = (name: string) =>
      applyCommand(
        idle,
        {
          ...(verbs["dispatch"]?.(idle) as Command),
          revision: many.get(name)?.sha256Hex ?? "",
          dispatch: { runId: "r", robotMissionName: name },
        },
        { ...ctx, inventory: many },
      );
    expect(dispatch("m200.json").outcome).toMatchObject({
      reason: RejectReason.REJECT_REASON_UNKNOWN_MISSION,
    });
    expect(dispatch("m199.json").outcome).toMatchObject({ kind: "accepted" });
  });

  it("dispatch checks the inventory before the revision", () => {
    const idle = state(A.ACTIVITY_IDLE);
    const unknown = applyCommand(
      idle,
      {
        ...(verbs["dispatch"]?.(idle) as Command),
        revision: "00",
        dispatch: { runId: "r", robotMissionName: "x.json" },
      },
      ctx,
    );
    expect(unknown.outcome).toMatchObject({ reason: RejectReason.REJECT_REASON_UNKNOWN_MISSION });
    const stale = applyCommand(
      idle,
      { ...(verbs["dispatch"]?.(idle) as Command), revision: "00" },
      ctx,
    );
    expect(stale.outcome).toMatchObject({ reason: RejectReason.REJECT_REASON_REVISION_MISMATCH });
  });

  it("a run walks its waypoints and ends DONE", () => {
    let s = applyCommand(
      state(A.ACTIVITY_IDLE),
      verbs["dispatch"]?.(state(A.ACTIVITY_IDLE)) as Command,
      ctx,
    ).state;
    const types: EventType[] = [];
    let result: MissionResult | undefined;
    for (let i = 0; i < 10 && result === undefined; i += 1) {
      const step = stepRun(s);
      s = step.state;
      types.push(...step.events.map((e) => e.type));
      result = step.runEnded;
    }
    expect(result).toBe(MissionResult.MISSION_RESULT_DONE);
    expect(types).toEqual([
      EventType.EVENT_TYPE_WAYPOINT_REACHED,
      EventType.EVENT_TYPE_CAPTURE_DONE,
      EventType.EVENT_TYPE_WAYPOINT_REACHED,
      EventType.EVENT_TYPE_CAPTURE_DONE,
      EventType.EVENT_TYPE_MISSION_FINISHED,
    ]);
    expect(s.activity).toBe(A.ACTIVITY_IDLE);
  });

  it("a guide robot's run starts in GUIDING, steps per waypoint without captures, and ends DONE (F-10)", () => {
    const idle = { ...initialState("guide"), activity: A.ACTIVITY_IDLE };
    let s = applyCommand(idle, verbs["dispatch"]?.(idle) as Command, ctx).state;
    expect(s.activity).toBe(A.ACTIVITY_GUIDING);
    const types: EventType[] = [];
    const reached: number[] = [];
    let result: MissionResult | undefined;
    for (let i = 0; i < 10 && result === undefined; i += 1) {
      const step = stepRun(s);
      s = step.state;
      types.push(...step.events.map((e) => e.type));
      if (result === undefined && step.runEnded === undefined) {
        expect(s.activity).toBe(A.ACTIVITY_GUIDING);
        reached.push(s.reached);
      }
      result = step.runEnded;
    }
    expect(result).toBe(MissionResult.MISSION_RESULT_DONE);
    expect(reached).toEqual([1]);
    expect(types).toEqual([
      EventType.EVENT_TYPE_WAYPOINT_REACHED,
      EventType.EVENT_TYPE_WAYPOINT_REACHED,
      EventType.EVENT_TYPE_MISSION_FINISHED,
    ]);
  });

  it("a paused guided run resumes to GUIDING", () => {
    const guiding = state(A.ACTIVITY_GUIDING);
    const paused = applyCommand(guiding, verbs["pause"]?.(guiding) as Command, ctx).state;
    expect(paused).toMatchObject({ activity: A.ACTIVITY_PAUSED, resumeTo: A.ACTIVITY_GUIDING });
    const resumed = applyCommand(paused, verbs["resume"]?.(paused) as Command, ctx).state;
    expect(resumed.activity).toBe(A.ACTIVITY_GUIDING);
  });

  it("end mission returns home and ends CANCELLED", () => {
    const running = state(A.ACTIVITY_NAVIGATING);
    const ending = applyCommand(running, verbs["end_mission"]?.(running) as Command, ctx).state;
    const step = stepRun(ending);
    expect(step.runEnded).toBe(MissionResult.MISSION_RESULT_CANCELLED);
    expect(step.state.activity).toBe(A.ACTIVITY_IDLE);
  });

  it("skipping the last waypoint ends the run", () => {
    const last = state(A.ACTIVITY_NAVIGATING, { waypoint: 1 });
    const t = applyCommand(last, verbs["skip_poi"]?.(last) as Command, ctx);
    expect(t.events[0]).toMatchObject({
      type: EventType.EVENT_TYPE_WAYPOINT_SKIPPED,
      nodeId: 2,
      reason: "closed",
    });
    expect(t.runEnded).toBe(MissionResult.MISSION_RESULT_DONE);
  });
});
