/**
 * Whether a robot counts as online (F-10, Technical Plan §4): while it is
 * connected and the server's clock is before its lease end. A stopped
 * robot-link renews nothing, so every robot turns Offline within 65 s.
 */
import type { RobotStatus } from "@humanagi/design-system";
import type { FleetRobot } from "./fleet-api";

/** Online by the lease, with `now` (browser ms) corrected by the server-time offset. */
export function isOnline(
  robot: Pick<FleetRobot, "connected" | "onlineUntil">,
  now: number,
  offsetMs: number,
): boolean {
  if (!robot.connected || robot.onlineUntil === null) return false;
  return now + offsetMs < Date.parse(robot.onlineUntil);
}

const STATUSES = new Set<RobotStatus>([
  "idle",
  "charging",
  "inspecting",
  "guiding",
  "navigating",
  "paused",
  "error",
  "maintenance",
]);

/** The status a card shows: Offline when not online, else the activity (unknown reads as Idle). */
export function statusOf(robot: Pick<FleetRobot, "activity">, online: boolean): RobotStatus {
  if (!online) return "offline";
  const activity = robot.activity as RobotStatus | null;
  return activity !== null && STATUSES.has(activity) ? activity : "idle";
}

/** When the lease runs out, in browser ms; null when there is none. */
export function leaseEndsAt(
  robot: Pick<FleetRobot, "onlineUntil">,
  offsetMs: number,
): number | null {
  return robot.onlineUntil === null ? null : Date.parse(robot.onlineUntil) - offsetMs;
}
