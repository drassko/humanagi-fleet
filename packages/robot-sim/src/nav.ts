// The simulated nav stack: a pure state machine (F-06 design, item 24).
// applyCommand runs R1 steps 5–7 (state, inventory, revision); the robot runs
// steps 1–4 first. stepRun advances a run by one phase. A guide robot (F-10
// Technical Plan §11) runs its mission in GUIDING: one step per waypoint, no
// captures.
import {
  Activity,
  ErrorReason,
  EventType,
  MissionResult,
  RejectReason,
  CommandVerb,
  type Command,
} from "@humanagi/proto";

export interface MissionFile {
  name: string;
  content: string;
  sha256: Uint8Array;
  sha256Hex: string;
  /** Route graph nodes of the mission's navigate steps, in order. */
  nodes: number[];
  /**
   * F-18b: captures per navigate, in the same order: the stop `measure` steps
   * between that navigate and the next with a capturing entry. Undefined for a
   * mission with no `measure` step, which captures once at every navigate.
   */
  captures?: number[];
  /** F-18b: stop `measure` steps before the first navigate, taken at `startNode`. */
  startCaptures?: number;
  /** F-18b: the relocate step's node (its `init_node_id`). */
  startNode?: number;
  /** F-18b: the graph file the relocate step names (its file name). */
  graphFile?: string;
  /** F-18b: every step of the mission, and the index of each navigate among them. */
  steps?: { total: number; navigateAt: number[] };
}

/** What the robot does with a run: inspect at each waypoint, or guide a person. */
export type RobotRole = "inspection" | "guide";

export interface NavState {
  role: RobotRole;
  activity: Activity;
  /** The activity to return to on resume. */
  resumeTo: Activity;
  runId: string;
  mission: string | undefined;
  manualRun: boolean;
  /** Index into the mission's nodes of the next waypoint. */
  waypoint: number;
  reached: number;
  nodes: number[];
  /** F-18b: the running mission's captures per navigate (MissionFile.captures). */
  captures: number[] | undefined;
  /** F-18b: captures still to take at the start node, before the first navigate. */
  startCaptures: number;
  startNode: number;
  /** end_mission accepted: the robot is returning home. */
  ending: boolean;
  missionResult: MissionResult;
  errorId: string;
  errorReason: ErrorReason;
}

export interface NavEvent {
  type: EventType;
  nodeId?: number;
  reason?: string;
  capture?: boolean;
  /** F-18b: the captures a stop `measure` step made, each at the robot's current node. */
  captures?: { node: number }[];
}

export type Outcome =
  | { kind: "rejected"; reason: RejectReason; detail: string }
  /** now: COMPLETED at once; run_end: when the run ends; idle: when the robot is idle. */
  | { kind: "accepted"; complete: "now" | "run_end" | "idle" };

export interface Transition {
  outcome: Outcome;
  state: NavState;
  events: NavEvent[];
  /** Set when this transition ended a run. */
  runEnded?: MissionResult;
}

/** At most this many mission files are listed in `MissionInventory` (F-06 §2). */
export const INVENTORY_LIMIT = 200;

/**
 * The mission files the robot lists: the first INVENTORY_LIMIT by name. A file
 * beyond them is not offered, so a dispatch naming it is UNKNOWN_MISSION.
 */
export function listedMissions(inventory: ReadonlyMap<string, MissionFile>): MissionFile[] {
  return [...inventory.values()]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, INVENTORY_LIMIT);
}

export interface NavContext {
  inventory: ReadonlyMap<string, MissionFile>;
  newId: () => string;
}

export function initialState(role: RobotRole = "inspection"): NavState {
  return {
    role,
    activity: Activity.ACTIVITY_IDLE,
    resumeTo: Activity.ACTIVITY_IDLE,
    runId: "",
    mission: undefined,
    manualRun: false,
    waypoint: 0,
    reached: 0,
    nodes: [],
    captures: undefined,
    startCaptures: 0,
    startNode: 0,
    ending: false,
    missionResult: MissionResult.MISSION_RESULT_UNSPECIFIED,
    errorId: "",
    errorReason: ErrorReason.ERROR_REASON_UNSPECIFIED,
  };
}

export function verbOf(command: Command): CommandVerb {
  if (command.dispatch) return CommandVerb.COMMAND_VERB_DISPATCH;
  if (command.pause) return CommandVerb.COMMAND_VERB_PAUSE;
  if (command.resume) return CommandVerb.COMMAND_VERB_RESUME;
  if (command.skipPoi) return CommandVerb.COMMAND_VERB_SKIP_POI;
  if (command.endMission) return CommandVerb.COMMAND_VERB_END_MISSION;
  if (command.stopRequest) return CommandVerb.COMMAND_VERB_STOP_REQUEST;
  if (command.reset) return CommandVerb.COMMAND_VERB_RESET;
  return CommandVerb.COMMAND_VERB_UNSPECIFIED;
}

const RUNNING = new Set([
  Activity.ACTIVITY_NAVIGATING,
  Activity.ACTIVITY_INSPECTING,
  Activity.ACTIVITY_GUIDING,
]);

export function isRunning(state: NavState): boolean {
  return RUNNING.has(state.activity) || state.activity === Activity.ACTIVITY_PAUSED;
}

/** The verbs allowed in a state (StateSnapshot.allowed_commands), as the table says. */
export function allowedVerbs(state: NavState): CommandVerb[] {
  const V = CommandVerb;
  switch (state.activity) {
    case Activity.ACTIVITY_IDLE:
      return [V.COMMAND_VERB_DISPATCH, V.COMMAND_VERB_STOP_REQUEST];
    case Activity.ACTIVITY_NAVIGATING:
    case Activity.ACTIVITY_INSPECTING:
    case Activity.ACTIVITY_GUIDING:
      return [
        V.COMMAND_VERB_PAUSE,
        V.COMMAND_VERB_SKIP_POI,
        V.COMMAND_VERB_END_MISSION,
        V.COMMAND_VERB_STOP_REQUEST,
      ];
    case Activity.ACTIVITY_PAUSED:
      return [V.COMMAND_VERB_RESUME, V.COMMAND_VERB_END_MISSION, V.COMMAND_VERB_STOP_REQUEST];
    case Activity.ACTIVITY_ERROR:
      return [V.COMMAND_VERB_STOP_REQUEST, V.COMMAND_VERB_RESET];
    default:
      // CHARGING and MAINTENANCE (scenario setup only), or unknown.
      return [V.COMMAND_VERB_STOP_REQUEST];
  }
}

const rejected = (state: NavState, reason: RejectReason, detail: string): Transition => ({
  outcome: { kind: "rejected", reason, detail },
  state,
  events: [],
});

const accepted = (
  state: NavState,
  complete: "now" | "run_end" | "idle",
  events: NavEvent[] = [],
  runEnded?: MissionResult,
): Transition => ({
  outcome: { kind: "accepted", complete },
  state,
  events,
  ...(runEnded ? { runEnded } : {}),
});

/** Ends the run (if any) and returns to IDLE with the given result. */
export function endRun(
  state: NavState,
  result: MissionResult,
  reason: string,
): { state: NavState; events: NavEvent[] } {
  return {
    state: {
      ...state,
      activity: Activity.ACTIVITY_IDLE,
      resumeTo: Activity.ACTIVITY_IDLE,
      ending: false,
      missionResult: result,
      waypoint: 0,
      reached: 0,
      startCaptures: 0,
    },
    events: [{ type: EventType.EVENT_TYPE_MISSION_FINISHED, ...(reason ? { reason } : {}) }],
  };
}

/** Starts a run on a mission file. */
export function startRun(
  state: NavState,
  file: MissionFile,
  runId: string,
  manualRun: boolean,
): NavState {
  const first = state.role === "guide" ? Activity.ACTIVITY_GUIDING : Activity.ACTIVITY_NAVIGATING;
  return {
    ...state,
    activity: first,
    resumeTo: first,
    runId,
    mission: file.name,
    manualRun,
    waypoint: 0,
    reached: 0,
    nodes: file.nodes,
    captures: file.captures,
    startCaptures: state.role === "guide" ? 0 : (file.startCaptures ?? 0),
    startNode: file.startNode ?? 0,
    ending: false,
    missionResult: MissionResult.MISSION_RESULT_UNSPECIFIED,
  };
}

/** The captures a stop's `measure` steps make, each at `node` (F-18b §8). */
const capturesAt = (node: number, count: number): { node: number }[] =>
  Array.from({ length: count }, () => ({ node }));

/** R1 steps 5–7, then the state change. The robot has already run steps 1–4. */
export function applyCommand(state: NavState, command: Command, ctx: NavContext): Transition {
  const verb = verbOf(command);
  if (!allowedVerbs(state).includes(verb)) {
    return rejected(
      state,
      RejectReason.REJECT_REASON_NOT_ALLOWED_IN_STATE,
      `not allowed while ${Activity[state.activity]}`,
    );
  }

  if (verb === CommandVerb.COMMAND_VERB_DISPATCH) {
    const name = command.dispatch?.robotMissionName ?? "";
    const file = ctx.inventory.get(name);
    const listed =
      file !== undefined &&
      (ctx.inventory.size <= INVENTORY_LIMIT || listedMissions(ctx.inventory).includes(file));
    if (!file || !listed)
      return rejected(state, RejectReason.REJECT_REASON_UNKNOWN_MISSION, `no mission file ${name}`);
    if (command.revision !== file.sha256Hex) {
      return rejected(
        state,
        RejectReason.REJECT_REASON_REVISION_MISMATCH,
        `mission file is now ${file.sha256Hex}`,
      );
    }
    const next = startRun(state, file, command.dispatch?.runId ?? "", false);
    return accepted(next, "run_end", [{ type: EventType.EVENT_TYPE_MISSION_STARTED }]);
  }

  if (verb === CommandVerb.COMMAND_VERB_STOP_REQUEST) {
    if (state.activity === Activity.ACTIVITY_ERROR) return accepted(state, "now");
    const reason = command.stopRequest?.reason ?? "";
    const events: NavEvent[] = [];
    let base = state;
    let runEnded: MissionResult | undefined;
    if (isRunning(state)) {
      const ended = endRun(state, MissionResult.MISSION_RESULT_CANCELLED, "Stop request");
      base = ended.state;
      events.push(...ended.events);
      runEnded = MissionResult.MISSION_RESULT_CANCELLED;
    }
    const next: NavState = {
      ...base,
      activity: Activity.ACTIVITY_ERROR,
      resumeTo: Activity.ACTIVITY_IDLE,
      ending: false,
      errorId: ctx.newId(),
      errorReason: ErrorReason.ERROR_REASON_STOP_REQUEST,
    };
    events.push({ type: EventType.EVENT_TYPE_ERROR_RAISED, ...(reason ? { reason } : {}) });
    return accepted(next, "now", events, runEnded);
  }

  if (verb === CommandVerb.COMMAND_VERB_RESET) {
    if (command.revision !== state.errorId) {
      return rejected(
        state,
        RejectReason.REJECT_REASON_REVISION_MISMATCH,
        `the latched error is ${state.errorId}`,
      );
    }
    const next: NavState = {
      ...state,
      activity: Activity.ACTIVITY_IDLE,
      resumeTo: Activity.ACTIVITY_IDLE,
      errorId: "",
      errorReason: ErrorReason.ERROR_REASON_UNSPECIFIED,
    };
    return accepted(next, "now", [{ type: EventType.EVENT_TYPE_ERROR_CLEARED }]);
  }

  // Run-scoped verbs: the revision is the run_id.
  if (command.revision !== state.runId) {
    return rejected(
      state,
      RejectReason.REJECT_REASON_REVISION_MISMATCH,
      `the current run is ${state.runId}`,
    );
  }
  switch (verb) {
    case CommandVerb.COMMAND_VERB_PAUSE:
      return accepted(
        { ...state, activity: Activity.ACTIVITY_PAUSED, resumeTo: state.activity },
        "now",
      );
    case CommandVerb.COMMAND_VERB_RESUME:
      return accepted({ ...state, activity: state.resumeTo }, "now");
    case CommandVerb.COMMAND_VERB_END_MISSION:
      // From PAUSED too: the robot moves again to return home.
      return accepted({ ...state, ending: true, activity: Activity.ACTIVITY_NAVIGATING }, "idle");
    case CommandVerb.COMMAND_VERB_SKIP_POI: {
      const nodeId = state.nodes[state.waypoint] ?? -1;
      const reason = command.skipPoi?.reason || "Skipped by the platform";
      const skipped: NavState = {
        ...state,
        activity: state.role === "guide" ? Activity.ACTIVITY_GUIDING : Activity.ACTIVITY_NAVIGATING,
        waypoint: state.waypoint + 1,
      };
      const events: NavEvent[] = [{ type: EventType.EVENT_TYPE_WAYPOINT_SKIPPED, nodeId, reason }];
      if (skipped.waypoint >= skipped.nodes.length) {
        const ended = endRun(skipped, MissionResult.MISSION_RESULT_DONE, "");
        return accepted(
          ended.state,
          "now",
          [...events, ...ended.events],
          MissionResult.MISSION_RESULT_DONE,
        );
      }
      return accepted(skipped, "now", events);
    }
    default:
      return rejected(state, RejectReason.REJECT_REASON_UNSUPPORTED, "unsupported verb");
  }
}

/** The next phase of a running, unpaused run. */
export function stepRun(state: NavState): {
  state: NavState;
  events: NavEvent[];
  runEnded?: MissionResult;
} {
  if (state.ending) {
    const ended = endRun(
      state,
      MissionResult.MISSION_RESULT_CANCELLED,
      "Mission ended by the platform",
    );
    return { ...ended, runEnded: MissionResult.MISSION_RESULT_CANCELLED };
  }
  const nodeId = state.nodes[state.waypoint] ?? -1;
  if (state.activity === Activity.ACTIVITY_GUIDING) {
    // A guided run: reach the next waypoint and keep guiding; no capture.
    const next: NavState = {
      ...state,
      reached: state.reached + 1,
      waypoint: state.waypoint + 1,
    };
    const events: NavEvent[] = [{ type: EventType.EVENT_TYPE_WAYPOINT_REACHED, nodeId }];
    if (next.waypoint >= next.nodes.length) {
      const ended = endRun(next, MissionResult.MISSION_RESULT_DONE, "");
      return {
        state: ended.state,
        events: [...events, ...ended.events],
        runEnded: MissionResult.MISSION_RESULT_DONE,
      };
    }
    return { state: next, events };
  }
  if (state.activity === Activity.ACTIVITY_NAVIGATING && state.startCaptures > 0) {
    // F-18b: a first stop on the start node has no navigate of its own.
    return {
      state: { ...state, startCaptures: 0 },
      events: [
        {
          type: EventType.EVENT_TYPE_CAPTURE_DONE,
          nodeId: state.startNode,
          capture: true,
          captures: capturesAt(state.startNode, state.startCaptures),
        },
      ],
    };
  }
  if (state.activity === Activity.ACTIVITY_NAVIGATING) {
    const reached: NavEvent = { type: EventType.EVENT_TYPE_WAYPOINT_REACHED, nodeId };
    if (state.captures !== undefined && (state.captures[state.waypoint] ?? 0) === 0) {
      // F-18b: an anchor, or a stop with no capturing measure: nothing to inspect.
      const next: NavState = { ...state, reached: state.reached + 1, waypoint: state.waypoint + 1 };
      if (next.waypoint >= next.nodes.length) {
        const ended = endRun(next, MissionResult.MISSION_RESULT_DONE, "");
        return {
          state: ended.state,
          events: [reached, ...ended.events],
          runEnded: MissionResult.MISSION_RESULT_DONE,
        };
      }
      return { state: next, events: [reached] };
    }
    return {
      state: { ...state, activity: Activity.ACTIVITY_INSPECTING, reached: state.reached + 1 },
      events: [reached],
    };
  }
  if (state.activity === Activity.ACTIVITY_INSPECTING) {
    const next: NavState = {
      ...state,
      activity: Activity.ACTIVITY_NAVIGATING,
      waypoint: state.waypoint + 1,
    };
    const count = state.captures?.[state.waypoint];
    const events: NavEvent[] = [
      {
        type: EventType.EVENT_TYPE_CAPTURE_DONE,
        nodeId,
        capture: true,
        ...(count === undefined ? {} : { captures: capturesAt(nodeId, count) }),
      },
    ];
    if (next.waypoint >= next.nodes.length) {
      const ended = endRun(next, MissionResult.MISSION_RESULT_DONE, "");
      return {
        state: ended.state,
        events: [...events, ...ended.events],
        runEnded: MissionResult.MISSION_RESULT_DONE,
      };
    }
    return { state: next, events };
  }
  return { state, events: [] };
}
