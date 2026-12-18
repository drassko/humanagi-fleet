/**
 * The fleet read as the console calls it (F-10, Technical Plan §3.1, §4).
 *
 * - The fleet query (`["fleet", site | "all"]`) is read at load, after a burst
 *   of live site reloads, and every 20 s while the page is visible: the
 *   re-read keeps every robot's lease fresh, since the 30 s lease renewal
 *   publishes no event.
 * - Each card renders from its own row (`["fleet-robot", id]`), filled from
 *   the fleet read and refreshed alone with `?robotId=` when a live event for
 *   that robot arrives.
 * - Every answer carries the server's clock; the offset to the browser's clock
 *   corrects the lease check (lease.ts).
 */
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { fleetKey, fleetRobotKey } from "../../shell/LiveProvider";
import { call } from "../people-api";

/** One robot as `GET /v1/fleet` answers it. */
export interface FleetRobot {
  id: string;
  name: string;
  siteId: string;
  role: "inspection" | "guide";
  model: { code: string; name: string };
  connected: boolean;
  onlineUntil: string | null;
  connectedAt: string | null;
  stateChangedAt: string | null;
  supportedCommands: { verb: string; effect: string | null }[] | null;
  allowedCommands: string[] | null;
  errorReason: string | null;
  errorResetRequired: boolean | null;
  maintenanceReason: string | null;
  charging: boolean | null;
  missionName: string | null;
  progress: { reached: number; total: number } | null;
  lastSeenAt: string | null;
  activity: string | null;
  paused: boolean;
  runId: string | null;
  manualRun: boolean;
  errorId: string | null;
  errorSince: string | null;
  batteryPercent: number | null;
  link: { type: string | null; signalPercent: number | null };
  latestStop: {
    commandId: string;
    state: "queued" | "accepted" | "rejected" | "completed" | "expired";
    issuedAt: string;
    expiresAt: string;
    issuedBy: string | null;
  } | null;
}

export interface Fleet {
  serverTime: string;
  sites: { id: string; name: string }[];
  robots: FleetRobot[];
  truncated: boolean;
}

/** A robot's row with the clock offset of the read that brought it. */
export interface FleetRow {
  robot: FleetRobot;
  /** Server clock minus browser clock, in ms. */
  offsetMs: number;
}

/** The re-read interval while the page is visible (F-10 Technical Plan §4). */
export const FLEET_REREAD_MS = 20_000;

export const fleetApi = {
  fleet: (query: { siteId?: string; robotId?: string } = {}) => {
    const params = new URLSearchParams();
    if (query.siteId !== undefined) params.set("siteId", query.siteId);
    if (query.robotId !== undefined) params.set("robotId", query.robotId);
    const qs = params.toString();
    return call<Fleet>(`/v1/fleet${qs === "" ? "" : `?${qs}`}`);
  },
};

const offsetOf = (serverTime: string, receivedAt: number): number =>
  Date.parse(serverTime) - receivedAt;

/** Reads the fleet and fills every robot's row. */
export async function readFleet(
  queryClient: QueryClient,
  site: string,
): Promise<Fleet & { offsetMs: number }> {
  const fleet = await fleetApi.fleet(site === "all" ? {} : { siteId: site });
  const offsetMs = offsetOf(fleet.serverTime, Date.now());
  for (const robot of fleet.robots) {
    queryClient.setQueryData<FleetRow>(fleetRobotKey(robot.id), { robot, offsetMs });
  }
  return { ...fleet, offsetMs };
}

/** The fleet query, re-read every 20 s while the page is visible. */
export function useFleet(site: string) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: fleetKey(site),
    queryFn: () => readFleet(queryClient, site),
    refetchInterval: FLEET_REREAD_MS,
    // TanStack Query pauses the interval while the tab is hidden by default.
  });
}

/** One robot's row: from the fleet read, refreshed alone with `?robotId=` on its live events. */
export function useFleetRobot(robotId: string) {
  return useQuery({
    queryKey: fleetRobotKey(robotId),
    queryFn: async (): Promise<FleetRow | null> => {
      const fleet = await fleetApi.fleet({ robotId });
      const robot = fleet.robots[0];
      return robot === undefined
        ? null
        : { robot, offsetMs: offsetOf(fleet.serverTime, Date.now()) };
    },
    // Filled by the fleet read; fetched again only when an event invalidates it.
    staleTime: Number.POSITIVE_INFINITY,
  });
}
