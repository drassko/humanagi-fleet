// The dev fleet's control channel (F-43): lines typed in the `pnpm dev:fleet`
// terminal change a running robot without restarting it. No port is opened.
// The commands are the script actions (script.ts) spelled for typing, so a
// command and a script step change a robot the same way. Dev only.
import type { RunningFleet } from "./fleet.js";
import { activityName, applyAction, parseAction, type Action } from "./script.js";

export const HELP = `Dev-fleet commands (one per line; <robot> is a scene name such as SIM-03):
  help | list
  <robot> run | pause | resume
  <robot> error <reason> ["message"]      e.g. SIM-08 error position_lost "Lost near WP 2"
  <robot> clear
  <robot> maintenance ["reason"] | maintenance-end
  <robot> activity idle|charging|navigating
  <robot> battery <percent> [charging]
  <robot> link wifi|cellular_4g|cellular_5g|ethernet <signal>
  <robot> offline <seconds>
  <robot> script on|off`;

export type Control =
  | { kind: "help" }
  | { kind: "list" }
  | { kind: "script"; robot: string; on: boolean }
  | { kind: "action"; robot: string; action: Action };

/** Words of a line; "double quotes" keep spaces. */
export function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? "");
}

/** Parses one line: a command, { error } with the reason, or null for a blank line. */
export function parseControl(line: string): Control | { error: string } | null {
  const w = words(line.trim());
  const [first, verb, ...args] = w;
  if (first === undefined) return null;
  if (first === "help") return { kind: "help" };
  if (first === "list") return { kind: "list" };
  if (verb === undefined) return { error: `"${first}" needs a command: type help` };
  const robot = first;
  if (verb === "script") {
    if (args[0] !== "on" && args[0] !== "off") return { error: "script takes on or off" };
    return { kind: "script", robot, on: args[0] === "on" };
  }
  const num = (v: string | undefined): number | undefined =>
    v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined;
  let raw: Record<string, unknown>;
  switch (verb) {
    case "error":
      raw = { do: verb, reason: args[0], ...(args[1] !== undefined ? { message: args[1] } : {}) };
      break;
    case "maintenance":
      raw = { do: verb, ...(args[0] !== undefined ? { reason: args[0] } : {}) };
      break;
    case "battery":
      if (args[1] !== undefined && args[1] !== "charging") {
        return { error: "battery takes a percent and, optionally, the word charging" };
      }
      raw = { do: verb, percent: num(args[0]), ...(args[1] ? { charging: true } : {}) };
      break;
    case "link":
      raw = { do: verb, link: args[0], signal: num(args[1]) };
      break;
    case "activity":
      raw = { do: verb, activity: args[0] };
      break;
    case "offline":
      raw = { do: verb, forS: num(args[0]) };
      break;
    default:
      raw = { do: verb };
  }
  try {
    return { kind: "action", robot, action: parseAction(raw, robot) };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/**
 * Runs one parsed command against the fleet. `sceneNames` lists every robot
 * in the scene, so a robot that is not started is told apart from an unknown
 * one. Every outcome is one or more lines to `out`; a refused command changes
 * nothing.
 */
export function applyControl(
  fleet: Pick<RunningFleet, "robots" | "scripts" | "missionName">,
  sceneNames: readonly string[],
  control: Control | { error: string },
  out: (line: string) => void,
): void {
  if ("error" in control) {
    out(control.error);
    return;
  }
  if (control.kind === "help") {
    out(HELP);
    return;
  }
  if (control.kind === "list") {
    for (const name of sceneNames) {
      const robot = fleet.robots.get(name);
      if (!robot) {
        out(`${name}  not started`);
        continue;
      }
      const r = robot.report;
      const script = fleet.scripts.get(name);
      out(
        `${name}  ${activityName(robot.state.activity)}  battery ${r.battery} %` +
          `${r.charging ? " charging" : ""}  ${r.online ? "online" : "offline"}` +
          `  script ${script ? (script.enabled ? "on" : "off") : "none"}`,
      );
    }
    return;
  }
  const robot = fleet.robots.get(control.robot);
  if (!robot) {
    out(
      sceneNames.includes(control.robot)
        ? `${control.robot} is not started in this scene`
        : `no robot ${control.robot} in the scene`,
    );
    return;
  }
  if (control.kind === "script") {
    const script = fleet.scripts.get(control.robot);
    if (!script) {
      out(`${control.robot} has no script`);
      return;
    }
    script.setEnabled(control.on);
    out(`${control.robot}: script ${control.on ? "on (from step 1)" : "off"}`);
    return;
  }
  try {
    applyAction(robot, control.action, fleet.missionName);
    out(`${control.robot}: ${control.action.type} done`);
  } catch (err) {
    out(`${control.robot}: ${control.action.type} refused: ${(err as Error).message}`);
  }
}
