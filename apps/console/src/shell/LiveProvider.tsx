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
 * - F-14a: pages ask for live positions (`useLivePositions`) and read the
 *   server's features (`useLiveFeatures`); a map change or a robot move
 *   re-reads the site's maps and positions.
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
  type LivePosition,
  type LiveRegistry,
  type LiveStatus,
  type PositionRobots,
} from "./live";

/** What the provider needs of a client; tests pass a fake. */
export interface LiveClientLike {
  start(): void;
  stop(): void;
  watch(site: string): () => void;
  /** F-14a: live positions for a site's robots, or all of them; watches the site too. */
  positions(
    site: string,
    robots: PositionRobots,
    onPose: (position: LivePosition) => void,
  ): () => void;
  /** F-14a: the server's features from its `ready`. */
  features(): string[];
}
export type CreateLiveClient = (options: LiveClientOptions) => LiveClientLike;

export const defaultCreateLiveClient: CreateLiveClient = (options) => new LiveClient(options);

/** The delay before a robot's queries, or the fleet query, are reloaded after the last event. */
export const LIVE_DEBOUNCE_MS = 250;

/** Query keys (F-10 Technical Plan §4). */
export const fleetKey = (site: string): QueryKey => ["fleet", site];
export const fleetRobotKey = (robotId: string): QueryKey => ["fleet-robot", robotId];
export const robotStateKey = (robotId: string): QueryKey => ["robot-state", robotId];
/** F-14a: a site's maps (F-13's list), a version's detail, and the positions read per Map. */
export const mapsKey = (siteId: string): QueryKey => ["maps", siteId];
export const mapVersionKey = (siteId: string, number: number): QueryKey => [
  "map-version",
  siteId,
  number,
];
export const positionsKey = (siteId: string, mapId: string): QueryKey => [
  "live-map-positions",
  siteId,
  mapId,
];
/** The prefix of every positions read of a site, whatever its Map. */
const positionsPrefix = (siteId: string): QueryKey => ["live-map-positions", siteId];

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
  // F-14a: the positions reads (every site and Map), so a reconnect re-reads them.
  ["live-map-positions"],
];

/**
 * F-12: the queries `robot.captures.changed` refreshes. The shell imports no
 * page module, so the keys are written here; LiveProvider.test.tsx checks they
 * equal robotCapturesKey and robotUploadsKey (capture-api.ts).
 */
/**
 * What an upload changes: the robot's captures and uploads, and (F-18b) every run
 * progress query of the robot's site, the prefix pages/runs/runs-api.ts writes
 * as progressPrefix (the shell imports no page module).
 */
export const captureKeys = (robotId: string, siteId?: string): QueryKey[] => [
  ["robot-captures", robotId],
  ["robot-uploads", robotId],
  ...(siteId === undefined ? [] : [["runs", siteId, "progress"]]),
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
  capturesLater: (robotId: string, siteId?: string) => void = () => undefined,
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
      if (event.robotId !== undefined) capturesLater(event.robotId, event.siteId);
      return [];
    },
    // F-14a: the site's current Map or version changed: its maps and positions.
    "site.maps.changed": (event) => [mapsKey(event.siteId), positionsPrefix(event.siteId)],
    // F-14a: a robot left or joined the site (sent for both sites).
    "robot.moved": (event) => [fleetKey(event.siteId), positionsPrefix(event.siteId)],
    // F-17a: a route, its draft, a version or a stored validity answer changed. Every route
    // query of the site sits under ["routes", siteId] (pages/routes), so one key reloads them.
    "site.route.changed": (event) => [["routes", event.siteId]],
    // F-18a: a dispatched run's status or delivery moved. Every run query of the site sits under
    // ["runs", siteId] (pages/runs/runs-api.ts runKey), so one key reloads them.
    "site.run.changed": (event) => [["runs", event.siteId]],
  };
}

interface LiveContextValue {
  watch: (site: string) => () => void;
  positions: (
    site: string,
    robots: PositionRobots,
    onPose: (position: LivePosition) => void,
  ) => () => void;
  status: LiveStatus;
  /** Null until the server's first `ready` on this client, and after a close. */
  features: readonly string[] | null;
}

/** A page's position request, kept so it can be (re)made on the current client. */
interface HeldPositions {
  site: string;
  robots: PositionRobots;
  onPose: (position: LivePosition) => void;
  release?: () => void;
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
  const [features, setFeatures] = useState<readonly string[] | null>(null);
  const client = useRef<LiveClientLike | null>(null);
  // How many pages watch each site, and the client's release for it. Pages'
  // effects run before this provider's, so a watch may come before the client.
  const counts = useRef(new Map<string, number>());
  const releases = useRef(new Map<string, () => void>());
  // F-14a: position requests, held like watches until the client exists.
  const held = useRef(new Set<HeldPositions>());

  useEffect(() => {
    const debounce = keyedDebounce(LIVE_DEBOUNCE_MS);
    const c = createClient({
      queryClient,
      context: () => contextOf(loadedHereNow()),
      registry: fleetRegistry(
        (robotId) =>
          debounce.call(`robot:${robotId}`, () => invalidate(queryClient, robotKeys(robotId))),
        (robotId, siteId) =>
          debounce.call(`captures:${robotId}`, () =>
            invalidate(queryClient, captureKeys(robotId, siteId)),
          ),
      ),
      onStatus: (s) => {
        setStatus(s);
        setFeatures(s === "live" ? c.features() : null);
      },
      onSiteReload: () => debounce.call("fleet", () => reloadSites(queryClient)),
    });
    client.current = c;
    for (const site of counts.current.keys()) releases.current.set(site, c.watch(site));
    for (const h of held.current) h.release = c.positions(h.site, h.robots, h.onPose);
    c.start();
    const watches = releases.current;
    const positionRequests = held.current;
    return () => {
      debounce.clear();
      client.current = null;
      watches.clear();
      for (const h of positionRequests) delete h.release;
      setFeatures(null);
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

  const positions = useCallback(
    (site: string, robots: PositionRobots, onPose: (position: LivePosition) => void) => {
      const h: HeldPositions = { site, robots, onPose };
      held.current.add(h);
      if (client.current !== null) h.release = client.current.positions(site, robots, onPose);
      return () => {
        held.current.delete(h);
        h.release?.();
        delete h.release;
      };
    },
    [],
  );

  const value = useMemo<LiveContextValue>(
    () => ({ status, watch, positions, features }),
    [status, watch, positions, features],
  );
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

/**
 * F-14a: live positions of a site's robots (a list, or "all") while the calling
 * page is mounted. `onPose` may change between renders without a new request.
 */
export function useLivePositions(
  siteId: string | undefined,
  robots: PositionRobots,
  onPose: (position: LivePosition) => void,
): void {
  const live = useContext(LiveContext);
  const handler = useRef(onPose);
  useEffect(() => {
    handler.current = onPose;
  });
  const key = robots === "all" ? "all" : [...new Set(robots)].sort().join(",");
  const positions = live?.positions;
  useEffect(() => {
    if (positions === undefined || siteId === undefined || key === "") return;
    return positions(siteId, key === "all" ? "all" : key.split(","), (p) => handler.current(p));
  }, [positions, siteId, key]);
}

/**
 * F-14a: the server's features ("positions"); null until the server is ready,
 * and after a close until it is ready again.
 */
export function useLiveFeatures(): readonly string[] | null {
  const live = useContext(LiveContext);
  return live === null ? null : live.features;
}

/** "live" while updates flow; "paused" after the socket closed, until it is ready again. */
export function useLiveStatus(): LiveStatus {
  return useContext(LiveContext)?.status ?? "live";
}
