// Synthetic test support: a fake live client for component tests (F-10).
/**
 * Records the sites pages watch and lets a test drive the client: report a
 * status, deliver an event through the registry, or reload a site, as the
 * real LiveClient would. No socket is opened.
 */
import type { LiveClientOptions, LivePosition, PositionRobots } from "../shell/live";
import type { CreateLiveClient, LiveClientLike } from "../shell/LiveProvider";

export class FakeLiveClient implements LiveClientLike {
  readonly watched = new Map<string, number>();
  started = false;
  stopped = false;
  /** F-14a: the position requests pages hold, and the features the server announced. */
  readonly positionRequests = new Set<{
    site: string;
    robots: PositionRobots;
    onPose: (position: LivePosition) => void;
  }>();
  private serverFeatures: string[] = [];

  constructor(readonly options: LiveClientOptions) {}

  start(): void {
    this.started = true;
  }
  stop(): void {
    this.stopped = true;
  }
  watch(site: string): () => void {
    this.watched.set(site, (this.watched.get(site) ?? 0) + 1);
    return () => {
      const n = (this.watched.get(site) ?? 1) - 1;
      if (n > 0) this.watched.set(site, n);
      else this.watched.delete(site);
    };
  }

  positions(
    site: string,
    robots: PositionRobots,
    onPose: (position: LivePosition) => void,
  ): () => void {
    const request = { site, robots, onPose };
    this.positionRequests.add(request);
    const unwatch = this.watch(site);
    return () => {
      if (this.positionRequests.delete(request)) unwatch();
    };
  }
  features(): string[] {
    return [...this.serverFeatures];
  }
  /** F-14a: sets the features and reports "live", as a server's ready does. */
  ready(features: string[]): void {
    this.serverFeatures = features;
    this.options.onStatus?.("live");
  }
  /** F-14a: delivers a live position to the pages that asked for its robot. */
  pose(position: LivePosition): void {
    for (const r of this.positionRequests) {
      if (r.site !== position.siteId) continue;
      if (r.robots === "all" || r.robots.includes(position.robotId)) r.onPose(position);
    }
  }

  status(status: "live" | "paused"): void {
    this.options.onStatus?.(status);
  }
  siteReloaded(site: string | null): void {
    this.options.onSiteReload?.(site);
  }
  /** Delivers an event as the client does: the registry's keys are invalidated. */
  event(event: {
    type: string;
    siteId: string;
    robotId?: string;
    commandId?: string;
    routeId?: string;
    /** F-18a: site.run.changed carries the run. */
    missionRunId?: string;
  }): void {
    const full = {
      v: 1 as const,
      tenantId: "7e000000-0000-4000-8000-000000000001",
      at: new Date().toISOString(),
      ...event,
    };
    for (const key of this.options.registry?.[event.type]?.(full) ?? []) {
      void this.options.queryClient.invalidateQueries({ queryKey: key });
    }
  }
}

/** A factory that keeps every client it made; the last is the live one. */
export function fakeLive(): {
  create: CreateLiveClient;
  clients: FakeLiveClient[];
  last(): FakeLiveClient;
} {
  const clients: FakeLiveClient[] = [];
  return {
    clients,
    create: (options) => {
      const c = new FakeLiveClient(options);
      clients.push(c);
      return c;
    },
    last() {
      const c = clients[clients.length - 1];
      if (c === undefined) throw new Error("no live client was created");
      return c;
    },
  };
}
