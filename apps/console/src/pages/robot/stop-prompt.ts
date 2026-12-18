/**
 * The "send a new stop" prompt (F-10, Technical Plan §5): shown on screen 02
 * and as the card's alert line when all of these hold:
 * - the latest stop request expired;
 * - the robot is online, reconnected after that stop expired, and its first
 *   status since reconnecting has arrived;
 * - it is still active (not error, idle, charging, maintenance or paused).
 * A robot that comes back holding a stop-request error has already applied
 * the stop: its acknowledgement was lost. No prompt then. The latest stop is
 * the newest by definition, so no newer one exists.
 */
import type { FleetRobot } from "../fleet/fleet-api";

const AT_REST = new Set(["error", "idle", "charging", "maintenance", "paused"]);

export function needsNewStop(
  robot: Pick<FleetRobot, "latestStop" | "connectedAt" | "stateChangedAt" | "activity">,
  online: boolean,
): boolean {
  const stop = robot.latestStop;
  if (stop === null || stop.state !== "expired" || !online) return false;
  if (robot.connectedAt === null || robot.stateChangedAt === null) return false;
  const connected = Date.parse(robot.connectedAt);
  if (!(connected > Date.parse(stop.expiresAt))) return false;
  if (!(Date.parse(robot.stateChangedAt) > connected)) return false;
  return robot.activity !== null && !AT_REST.has(robot.activity);
}
