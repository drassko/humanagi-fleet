/**
 * What a robot's row looks like on the fleet screens (F-10, Technical Plan §7):
 * its status, task line, alert line and "Updated" text, in the console's words
 * (CLAUDE.md §20.8: object first, sentence case, 24-hour times).
 */
import type { RobotCardAlert, RobotStatus } from "@humanagi/design-system";
import { needsNewStop } from "../robot/stop-prompt";
import type { FleetRobot, FleetRow } from "./fleet-api";
import { isOnline, statusOf } from "./lease";

const ERROR_REASON: Record<string, string> = {
  stop_request: "Stop request",
  position_lost: "Position lost",
  recovery_failed: "Recovery failed",
  nav_link_failure: "Navigation link failure",
  internal_check_failed: "Internal check failed",
  other: "Error",
};

/** A latched error's reason in words; unknown reasons read "Error". */
export function errorReasonText(reason: string | null): string {
  return (reason !== null ? ERROR_REASON[reason] : undefined) ?? "Error";
}

export const roleText = (role: FleetRobot["role"]): string =>
  role === "guide" ? "Meet & Greet" : "Inspection";

/** A 24-hour local time, "09:42". */
export function clockTime(iso: string): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

/** "5 s ago", "4 min ago", "3 h ago". */
export function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

/** Never connected: no presence row, or one with no connection on record. */
export const neverConnected = (r: FleetRobot): boolean =>
  r.connectedAt === null && r.lastSeenAt === null;

/** The counter's words (F-18b §7): "waypoint n of m", or "step n of m" where the robot counts steps. */
export function progressText(p: {
  reached: number;
  total: number;
  unit: "waypoint" | "step";
}): string {
  return `${p.unit === "step" ? "step" : "waypoint"} ${p.reached} of ${p.total}`;
}

/** The task line: the run with its progress, the maintenance reason, or what it is not doing. */
export function taskText(r: FleetRobot, status: RobotStatus): string {
  if (status === "offline" && neverConnected(r)) return "Never connected";
  if (status === "maintenance") return r.maintenanceReason ?? "Maintenance";
  if (r.runId !== null) {
    const mission = r.missionName ?? (r.manualRun ? "Manual run" : "Mission");
    return r.progress === null ? mission : `${mission} · ${progressText(r.progress)}`;
  }
  if (status === "charging") return "Charging · no mission";
  if (status === "navigating" || status === "guiding") return "Moving · no mission";
  if (status === "offline") return "No mission running";
  return "Ready · no mission";
}

export interface RobotView {
  robot: FleetRobot;
  online: boolean;
  status: RobotStatus;
  stopPrompt: boolean;
  task: string;
  alert: RobotCardAlert | undefined;
  /** "Updated 5 s ago", from the last state change; undefined while offline. */
  updated: string | undefined;
  /** Offline only: the last message, for the chip. */
  lastSeen: Date | undefined;
}

/** A row as the screens show it at browser time `now`. */
export function viewOf({ robot, offsetMs }: FleetRow, now: number): RobotView {
  const online = isOnline(robot, now, offsetMs);
  const status = statusOf(robot, online);
  const stopPrompt = needsNewStop(robot, online);
  const alert: RobotCardAlert | undefined = stopPrompt
    ? { tone: "warning", text: "Stop not confirmed · send a new stop" }
    : robot.errorId !== null && status !== "offline"
      ? {
          tone: "error",
          text:
            robot.errorSince === null
              ? errorReasonText(robot.errorReason)
              : `${errorReasonText(robot.errorReason)} · ${clockTime(robot.errorSince)}`,
        }
      : undefined;
  const serverNow = now + offsetMs;
  return {
    robot,
    online,
    status,
    stopPrompt,
    task: taskText(robot, status),
    alert,
    updated:
      online && robot.stateChangedAt !== null
        ? `Updated ${ago(serverNow - Date.parse(robot.stateChangedAt))}`
        : undefined,
    lastSeen:
      status === "offline" && robot.lastSeenAt !== null
        ? new Date(Date.parse(robot.lastSeenAt) - offsetMs)
        : undefined,
  };
}
