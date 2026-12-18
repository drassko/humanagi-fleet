// Scripted dev fleet (F-43): a robot's script in the scene file, the actions
// it and the dev-fleet control channel share, and the step runner. Dev and CI
// only; synthetic scenes (CLAUDE.md §5.2).
//
// A script: { "repeat": true, "steps": [{ "afterS": 40, "do": "pause" }, …] }.
// `afterS` counts from the previous step (from the start for the first). A step
// whose action does not fit the robot's state is logged and skipped: scripts
// and operators both act on a robot, so a script never assumes the state it
// left the robot in.
import { Activity, ErrorReason, LinkType } from "@humanagi/proto";
import { isRunning, type NavState } from "./nav.js";
import type { SimRobot } from "./robot.js";

export const LINKS: Record<string, LinkType> = {
  wifi: LinkType.LINK_TYPE_WIFI,
  cellular_4g: LinkType.LINK_TYPE_CELLULAR_4G,
  cellular_5g: LinkType.LINK_TYPE_CELLULAR_5G,
  ethernet: LinkType.LINK_TYPE_ETHERNET,
};

/** The protobuf error reason for a scene name such as "position_lost". */
export function errorReason(name: string): ErrorReason {
  const value = (ErrorReason as unknown as Record<string, ErrorReason | undefined>)[
    `ERROR_REASON_${name.toUpperCase()}`
  ];
  if (value === undefined) throw new Error(`unknown error reason ${name}`);
  return value;
}

const SETTABLE = {
  idle: Activity.ACTIVITY_IDLE,
  charging: Activity.ACTIVITY_CHARGING,
  navigating: Activity.ACTIVITY_NAVIGATING,
} as const;
type Settable = keyof typeof SETTABLE;

export type Action =
  | { type: "run" }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "error"; reason: string; message: string }
  | { type: "clear" }
  | { type: "maintenance"; reason: string }
  | { type: "maintenance-end" }
  | { type: "battery"; percent: number; charging?: boolean }
  | { type: "link"; link: string; signal: number }
  | { type: "activity"; activity: Settable }
  | { type: "offline"; forS: number };

export const ACTIONS: readonly Action["type"][] = [
  "run",
  "pause",
  "resume",
  "error",
  "clear",
  "maintenance",
  "maintenance-end",
  "battery",
  "link",
  "activity",
  "offline",
];

export interface Step {
  afterS: number;
  action: Action;
}

export interface Script {
  repeat: boolean;
  steps: Step[];
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Checks one action, as written in a scene step or typed on the control channel
 * (`{ do, …params }`); `where` names it in the error.
 */
export function parseAction(raw: Record<string, unknown>, where: string): Action {
  const type = raw["do"];
  const fail = (what: string): never => {
    throw new Error(`${where}: ${what}`);
  };
  switch (type) {
    case "run":
    case "pause":
    case "resume":
    case "clear":
    case "maintenance-end":
      return { type };
    case "error": {
      const reason = raw["reason"];
      if (typeof reason !== "string") return fail("error needs a reason");
      try {
        errorReason(reason);
      } catch {
        return fail(`unknown error reason ${reason}`);
      }
      const message = raw["message"];
      if (message !== undefined && typeof message !== "string") return fail("message is text");
      return { type, reason, message: message ?? "Latched error (synthetic)" };
    }
    case "maintenance": {
      const reason = raw["reason"];
      if (reason !== undefined && typeof reason !== "string") return fail("reason is text");
      return { type, reason: reason ?? "Maintenance (synthetic)" };
    }
    case "battery": {
      const percent = raw["percent"];
      if (!isNumber(percent) || percent < 0 || percent > 100) {
        return fail("battery needs a percent from 0 to 100");
      }
      const charging = raw["charging"];
      if (charging !== undefined && typeof charging !== "boolean") {
        return fail("charging is true or false");
      }
      return { type, percent, ...(charging !== undefined ? { charging } : {}) };
    }
    case "link": {
      const link = raw["link"];
      const signal = raw["signal"];
      if (typeof link !== "string" || !(link in LINKS)) {
        return fail(`link needs a type (${Object.keys(LINKS).join(", ")})`);
      }
      if (!isNumber(signal) || signal < 0 || signal > 100) {
        return fail("link needs a signal from 0 to 100");
      }
      return { type, link, signal };
    }
    case "activity": {
      const activity = raw["activity"];
      if (typeof activity !== "string" || !(activity in SETTABLE)) {
        return fail(`activity is one of ${Object.keys(SETTABLE).join(", ")}`);
      }
      return { type, activity: activity as Settable };
    }
    case "offline": {
      const forS = raw["forS"];
      if (!isNumber(forS) || forS <= 0) return fail("offline needs a positive forS");
      return { type, forS };
    }
    default:
      return fail(`unknown action ${String(type)} (one of ${ACTIONS.join(", ")})`);
  }
}

/** Checks a scene robot's `script`; errors name the robot and the step. */
export function parseScript(raw: unknown, robot: string): Script {
  if (typeof raw !== "object" || raw === null) throw new Error(`${robot}: script is an object`);
  const { repeat, steps } = raw as { repeat?: unknown; steps?: unknown };
  if (repeat !== undefined && typeof repeat !== "boolean") {
    throw new Error(`${robot}: script repeat is true or false`);
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error(`${robot}: script needs at least one step`);
  }
  const parsed = steps.map((step: unknown, i): Step => {
    const where = `${robot}: script step ${i + 1}`;
    if (typeof step !== "object" || step === null) throw new Error(`${where}: a step is an object`);
    const afterS = (step as { afterS?: unknown }).afterS;
    if (!isNumber(afterS) || afterS < 0) throw new Error(`${where}: afterS is a number ≥ 0`);
    return { afterS, action: parseAction(step as Record<string, unknown>, where) };
  });
  if (repeat === true && parsed.reduce((sum, s) => sum + s.afterS, 0) <= 0) {
    throw new Error(`${robot}: a repeating script needs a cycle longer than 0 s`);
  }
  return { repeat: repeat === true, steps: parsed };
}

/** The lower-case name of an activity, for messages ("paused"). */
export function activityName(activity: Activity): string {
  return (Activity[activity] ?? "unknown").replace(/^ACTIVITY_/, "").toLowerCase();
}

/** A run in progress: a running or paused activity with a run ID. */
const hasRun = (state: NavState): boolean => isRunning(state) && state.runId !== "";

/**
 * Applies one action to a robot, checking first that it fits the robot's
 * state (most setters do not check); throws the reason when it does not.
 */
export function applyAction(robot: SimRobot, action: Action, mission: string): void {
  const state = robot.state;
  const now = activityName(state.activity);
  const refuse = (why: string): never => {
    throw new Error(why);
  };
  const quiet = (what: string): void => {
    const free = new Set<Activity>(Object.values(SETTABLE));
    if (!free.has(state.activity) || hasRun(state)) {
      refuse(`${what} needs idle, charging or navigating without a run (now ${now})`);
    }
  };
  switch (action.type) {
    case "run":
      if (state.activity !== Activity.ACTIVITY_IDLE) refuse(`run needs idle (now ${now})`);
      robot.startManualRun(mission);
      return;
    case "pause":
      if (!hasRun(state) || state.activity === Activity.ACTIVITY_PAUSED || state.ending) {
        refuse(`pause needs a running run (now ${now})`);
      }
      robot.pauseRun();
      return;
    case "resume":
      if (state.activity !== Activity.ACTIVITY_PAUSED) refuse(`resume needs paused (now ${now})`);
      robot.resumeRun();
      return;
    case "error":
      if (state.activity === Activity.ACTIVITY_ERROR) refuse("already in error");
      robot.latchError(errorReason(action.reason), action.message);
      return;
    case "clear":
      if (state.activity !== Activity.ACTIVITY_ERROR) refuse(`clear needs error (now ${now})`);
      robot.clearError();
      return;
    case "maintenance":
      quiet("maintenance");
      robot.setMaintenance(action.reason);
      return;
    case "maintenance-end":
      if (state.activity !== Activity.ACTIVITY_MAINTENANCE) {
        refuse(`maintenance-end needs maintenance (now ${now})`);
      }
      robot.setMaintenance(null);
      return;
    case "activity":
      quiet("activity");
      robot.setActivity(SETTABLE[action.activity]);
      return;
    case "battery":
      robot.setBattery(action.percent, action.charging);
      return;
    case "link":
      robot.setLink(LINKS[action.link] ?? LinkType.LINK_TYPE_WIFI, action.signal);
      return;
    case "offline":
      robot.offlineFor(action.forS * 1000);
      return;
  }
}

export interface ScriptHandle {
  /** On, and not stopped. */
  readonly enabled: boolean;
  /** Off cancels the pending step; on (again) restarts from step 1. */
  setEnabled(on: boolean): void;
  /** For good: cancels the pending step. */
  stop(): void;
}

export interface ScriptContext {
  /** Applies an action; throws when it does not fit. */
  apply: (action: Action) => void;
  log: (message: string) => void;
  /** Called after every step, applied or skipped (tests count steps with it). */
  onStep?: (index: number, action: Action, applied: boolean) => void;
}

/** Runs a script on one setTimeout chain: at most one pending step at any time. */
export function runScript(script: Script, ctx: ScriptContext): ScriptHandle {
  let timer: NodeJS.Timeout | undefined;
  let index = 0;
  let enabled = true;
  let stopped = false;

  const cancel = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const arm = (): void => {
    const step = script.steps[index];
    if (!step) return;
    timer = setTimeout(fire, step.afterS * 1000);
  };
  const fire = (): void => {
    timer = undefined;
    const step = script.steps[index];
    if (stopped || !enabled || !step) return;
    let applied = true;
    try {
      ctx.apply(step.action);
    } catch (err) {
      applied = false;
      ctx.log(`step ${index + 1} (${step.action.type}) skipped: ${(err as Error).message}`);
    }
    ctx.onStep?.(index, step.action, applied);
    index += 1;
    if (index >= script.steps.length) {
      if (!script.repeat) return;
      index = 0;
    }
    arm();
  };

  arm();
  return {
    get enabled() {
      return enabled && !stopped;
    },
    setEnabled(on: boolean) {
      if (stopped) return;
      cancel();
      enabled = on;
      if (on) {
        index = 0;
        arm();
      }
    },
    stop() {
      stopped = true;
      cancel();
    },
  };
}
