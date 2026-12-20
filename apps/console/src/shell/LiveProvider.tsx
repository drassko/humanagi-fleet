/**
 * The console's live updates (F-10, Technical Plan §4): one LiveClient per
 * signed-in tenant session, started when the signed-in layout mounts and
 * stopped on sign-out or a tenant switch (the layout keys it by tenant).
 *
 * - Robot events refresh that robot's fleet row and dashboard state, 250 ms
 *   after the last event for the robot, so a burst of changes costs one read.
 * - A burst of site reloads (subscribes after a connect, a revoke, a resync)
 *   becomes one reload of the fleet query, 250 ms after the last.
 * - Pages say which sites they watch (`useWatchSites`) and read whether
 *   updates are flowing (`useLiveStatus`).
 */
import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { contextOf, loadedHereNow } from "./api";
import {
  LiveClient,
  type ClientLiveEvent,
  type LiveClientOptions,
  type LiveRegistry,
  type LiveStatus,
} from "./live";

/** What the provider needs of a client; tests pass a fake. */
export interface LiveClientLike {
  start(): void;
  stop(): void;
  watch(site: string): () => void;
}
export type CreateLiveClient = (options: LiveClientOptions) => LiveClientLike;

export const defaultCreateLiveClient: CreateLiveClient = (options) => new LiveClient(options);

/** The delay before a robot's queries, or the fleet query, are reloaded after the last event. */
export const LIVE_DEBOUNCE_MS = 250;

/** Query keys (F-10 Technical Plan §4). */
export const fleetKey = (site: string): QueryKey => ["fleet", site];
export const fleetRobotKey = (robotId: string): QueryKey => ["fleet-robot", robotId];
export const robotStateKey = (robotId: string): QueryKey => ["robot-state", robotId];

/**
 * Marks a robot's fleet row that no fleet query fills (screen 02's): a site
 * reload reloads it. The fleet's per-card rows are filled by the fleet read,
 * so reloading them too would read every robot twice (the scale budget).
 */
export const STANDALONE_ROW_META = { standalone: true } as const;

/**
 * What a site's (re)established subscription reloads: the fleet, the
 * standalone fleet rows, and every robot's state and sensor kit. An event that
 * committed before the subscription was in place is never sent (live.ts), so
 * the screens read again; only queries on screen refetch. The robot queries
 * carry no site, so all of them are reloaded.
 */
export const SITE_RELOAD_KEYS: readonly QueryKey[] = [
  ["fleet"],
  ["robot-state"],
  ["sensor-kit"],
  // F-12: the robot page's captures and uploads.
  ["robot-captures"],
  ["robot-uploads"],
];

/**
 * F-12: the queries `robot.captures.changed` refreshes. The shell imports no
 * page module, so the keys are written here; LiveProvider.test.tsx checks they
 * equal robotCapturesKey and robotUploadsKey (capture-api.ts).
 */
export const captureKeys = (robotId: string): QueryKey[] => [
  ["robot-captures", robotId],
  ["robot-uploads", robotId],
];

export function reloadSites(queryClient: QueryClient): void {
  invalidate(queryClient, [...SITE_RELOAD_KEYS]);
  void queryClient.invalidateQueries({
    queryKey: ["fleet-robot"],
    predicate: (query) => query.meta?.["standalone"] === true,
  });
}

/** The queries a robot's state or command event refreshes. */
export const robotKeys = (robotId: string): QueryKey[] => [
  fleetRobotKey(robotId),
  robotStateKey(robotId),
];

/**
 * F-10's registry: robot state and command events go through `later` (the
 * per-robot debounce); a certificate change reloads the fleet and the Robots
 * page's list at once.
 */
export function fleetRegistry(
  later: (robotId: string) => void,
  capturesLater: (robotId: string) => void = () => undefined,
): LiveRegistry {
  const robot = (event: ClientLiveEvent): QueryKey[] => {
    if (event.robotId !== undefined) later(event.robotId);
    return [];
  };
  return {
    "robot.state": robot,
    "robot.command.queued": robot,
    "robot.command.changed": robot,
    "robot.certificate.changed": (event) => [["fleet"], ["robots", event.siteId]],
    // F-11: the robot page's sensor kit panel. The shell imports no page module, so the
    // key is written here; LiveProvider.test.tsx checks it equals sensorKitKey (sensor-api.ts).
    "robot.sensors.changed": (event) =>
      event.robotId === undefined ? [] : [["sensor-kit", event.robotId]],
    // F-12: one event per verified file, manifest and refusal; debounced per robot.
    "robot.captures.changed": (event) => {
      if (event.robotId !== undefined) capturesLater(event.robotId);
      return [];
    },
  };
}

interface LiveContextValue {
  watch: (site: string) => () => void;
  status: LiveStatus;
}

const LiveContext = createContext<LiveContextValue | null>(null);

/** Calls `fn` `delayMs` after the last call for the same key. */
function keyedDebounce(delayMs: number) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  return {
    call(key: string, fn: () => void) {
      const t = timers.get(key);
      if (t !== undefined) clearTimeout(t);
      timers.set(
        key,
        setTimeout(() => {
          timers.delete(key);
          fn();
        }, delayMs),
      );
    },
    clear() {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}

function invalidate(queryClient: QueryClient, keys: QueryKey[]): void {
  for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
}

export function LiveProvider({
  children,
  createClient = defaultCreateLiveClient,
}: {
  children: ReactNode;
  createClient?: CreateLiveClient;
}) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>("live");
  const client = useRef<LiveClientLike | null>(null);
  // How many pages watch each site, and the client's release for it. Pages'
  // effects run before this provider's, so a watch may come before the client.
  const counts = useRef(new Map<string, number>());
  const releases = useRef(new Map<string, () => void>());

  useEffect(() => {
    const debounce = keyedDebounce(LIVE_DEBOUNCE_MS);
    const c = createClient({
      queryClient,
      context: () => contextOf(loadedHereNow()),
      registry: fleetRegistry(
        (robotId) =>
          debounce.call(`robot:${robotId}`, () => invalidate(queryClient, robotKeys(robotId))),
        (robotId) =>
          debounce.call(`captures:${robotId}`, () => invalidate(queryClient, captureKeys(robotId))),
      ),
      onStatus: setStatus,
      onSiteReload: () => debounce.call("fleet", () => reloadSites(queryClient)),
    });
    client.current = c;
    for (const site of counts.current.keys()) releases.current.set(site, c.watch(site));
    c.start();
    const held = releases.current;
    return () => {
      debounce.clear();
      client.current = null;
      held.clear();
      c.stop();
    };
  }, [createClient, queryClient]);

  const watch = useCallback((site: string) => {
    const n = (counts.current.get(site) ?? 0) + 1;
    counts.current.set(site, n);
    if (n === 1 && client.current !== null) {
      releases.current.set(site, client.current.watch(site));
    }
    return () => {
      const left = (counts.current.get(site) ?? 1) - 1;
      if (left > 0) {
        counts.current.set(site, left);
        return;
      }
      counts.current.delete(site);
      releases.current.get(site)?.();
      releases.current.delete(site);
    };
  }, []);

  const value = useMemo<LiveContextValue>(() => ({ status, watch }), [status, watch]);
  return <LiveContext value={value}>{children}</LiveContext>;
}

/** Watches the sites while the calling page is mounted; the order is kept, duplicates ignored. */
export function useWatchSites(siteIds: readonly string[]): void {
  const live = useContext(LiveContext);
  const key = [...new Set(siteIds)].join(",");
  const watch = live?.watch;
  useEffect(() => {
    if (watch === undefined || key === "") return;
    const releases = key.split(",").map((site) => watch(site));
    return () => {
      for (const release of releases) release();
    };
  }, [watch, key]);
}

/** "live" while updates flow; "paused" after the socket closed, until it is ready again. */
export function useLiveStatus(): LiveStatus {
  return useContext(LiveContext)?.status ?? "live";
}
