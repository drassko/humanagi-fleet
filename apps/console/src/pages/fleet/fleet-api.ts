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
import { fleetKey, fleetRobotKey, STANDALONE_ROW_META } from "../../shell/LiveProvider";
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
  /** `unit`: what the counts count, navigate steps reached or every mission step (F-18b §7). */
  progress: { reached: number; total: number; unit: "waypoint" | "step" } | null;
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

/** The fleet query's options: re-read every 20 s while the page is visible. */
export function fleetQueryOptions(queryClient: QueryClient, site: string) {
  return {
    queryKey: fleetKey(site),
    queryFn: () => readFleet(queryClient, site),
    refetchInterval: FLEET_REREAD_MS,
    // TanStack Query pauses the interval while the tab is hidden by default.
  };
}

/** The fleet query (screen 01). */
export function useFleet(site: string) {
  const queryClient = useQueryClient();
  return useQuery(fleetQueryOptions(queryClient, site));
}

/**
 * One robot's row: filled by the fleet read, refreshed alone with `?robotId=`
 * when an event invalidates it. `reread` re-reads it every 20 s while the page
 * is visible, for a page with no fleet query of its own (screen 02): the 30 s
 * lease renewal publishes no event, so without it a quiet, healthy robot's
 * lease would run out on screen.
 */
export function fleetRobotQueryOptions(robotId: string, reread = false) {
  return {
    queryKey: fleetRobotKey(robotId),
    queryFn: async (): Promise<FleetRow | null> => {
      const fleet = await fleetApi.fleet({ robotId });
      const robot = fleet.robots[0];
      return robot === undefined
        ? null
        : { robot, offsetMs: offsetOf(fleet.serverTime, Date.now()) };
    },
    staleTime: Number.POSITIVE_INFINITY,
    // A re-read row is screen 02's, which no fleet query fills: a site reload reloads it.
    ...(reread ? { refetchInterval: FLEET_REREAD_MS, meta: STANDALONE_ROW_META } : {}),
  };
}

/** One robot's row (see fleetRobotQueryOptions). */
export function useFleetRobot(robotId: string, options: { reread?: boolean } = {}) {
  return useQuery(fleetRobotQueryOptions(robotId, options.reread ?? false));
}
