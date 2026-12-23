/**
 * The console's live-event client (F-09). It keeps one WebSocket to
 * `/v1/live`, subscribes the sites the screens watch, and turns events into
 * TanStack Query invalidations. Live events are best-effort (ADR-0011): the
 * client reloads a site's data whenever its subscription is (re)established,
 * so a missed event never leaves a screen stale.
 *
 * - A site's queries are invalidated when its `subscribed` arrives (on every
 *   connect and reconnect, and for sites added later), and every watched
 *   site's on `resync`. Reloading when the socket merely opens could miss an
 *   event that commits before the subscription is in place.
 * - Close codes (`LIVE_CLOSE`): 4401 asks `/v1/me` why, so the existing REST
 *   handling chooses between Signed out and a reload; 4409 reloads the page,
 *   as REST does for `session-changed`; 4429 retries every 30 s; 4403 and
 *   4400 stop. Others reconnect with backoff (1 s doubling to 30 s, with jitter).
 * - A browser sees a refused handshake only as 1006; after three in a row the
 *   client asks `/v1/me` as well.
 * - F-14a: pages ask for a site's live positions (`positions`); the client
 *   sends the site's request after its `subscribed`, again after a reconnect or
 *   a revoke, and when the pages' robots change, and only to a server whose
 *   `ready` lists the "positions" feature.
 */
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { LIVE_CLOSE, parseLiveEventClient, type LivePose } from "@humanagi/shared/live";
import { navigation } from "./api.js";

const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const PROBE_AFTER_FAILURES = 3;
/** The most robots one position request names; above it the client asks for all (F-14a §2). */
export const MAX_POSITION_ROBOTS = 50;

/** The queries of a site that live events refresh; F-10 keys its fleet queries under it. */
export const liveSiteKey = (site: string): QueryKey => ["live", "site", site];

/** A parsed live event, as the registry receives it (F-10: the whole event, with robotId and commandId). */
export type ClientLiveEvent = NonNullable<ReturnType<typeof parseLiveEventClient>>;

/** Which queries an event type refreshes, beyond its site's; F-10 adds entries. */
export type LiveRegistry = Record<string, (event: ClientLiveEvent) => QueryKey[]>;

/** F-14a: a live position as pages receive it; `at` is when the robot took it (event time minus ageMs). */
export interface LivePosition {
  robotId: string;
  siteId: string;
  /** Milliseconds since the Unix epoch. */
  at: number;
  pose: LivePose;
}

/** Which robots a page wants positions for: a list, or every robot of the site. */
export type PositionRobots = readonly string[] | "all";

/** Whether live updates are flowing: "live" after the server's ready, "paused" once the socket closes. */
export type LiveStatus = "live" | "paused";

export interface LiveClientOptions {
  queryClient: Pick<QueryClient, "invalidateQueries" | "refetchQueries">;
  /** The tab's `X-HF-Context` value (`contextOf(loadedHereNow())`). */
  context: () => string | null;
  registry?: LiveRegistry;
  /** F-10: called with "live" on ready and "paused" when the socket closes. */
  onStatus?: (status: LiveStatus) => void;
  /**
   * F-10: called when a site's data was reloaded because its subscription was
   * (re)established or revoked, and with null on a resync (every watched site).
   * Screens that read across sites (the fleet) reload once per burst.
   */
  onSiteReload?: (site: string | null) => void;
  /** For tests. */
  WebSocketImpl?: new (url: string) => WebSocket;
  url?: (context: string) => string;
  random?: () => number;
  reload?: () => void;
  log?: (message: string) => void;
}

type ServerMessage = { type: string; site?: unknown; reason?: unknown; features?: unknown };

interface PositionRequest {
  robots: PositionRobots;
  onPose: (position: LivePosition) => void;
}

export class LiveClient {
  private ws: WebSocket | undefined;
  private readonly watched = new Map<string, number>();
  private readonly subscribed = new Set<string>();
  /** Set by the server's `ready`; subscriptions go out only after it, one at a time. */
  private ready = false;
  private toSubscribe: string[] = [];
  private inFlight: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private backoffMs = MIN_BACKOFF_MS;
  private failures = 0;
  private stopped = true;
  private readonly WS: new (url: string) => WebSocket;
  private readonly logged = new Set<string>();
  /** F-14a: the server's features from its `ready`; empty before it and after a close. */
  private serverFeatures: string[] = [];
  /** F-14a: each site's position requests, one per page. */
  private readonly positionRequests = new Map<string, Set<PositionRequest>>();
  /** F-14a: per site, the position request last sent on this socket ("off" after positions-off). */
  private readonly positionsSent = new Map<string, string>();
  /** Counts connections, so a refusal is logged once per site per connection. */
  private connection = 0;

  constructor(private readonly opts: LiveClientOptions) {
    this.WS = opts.WebSocketImpl ?? WebSocket;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const ws = this.ws;
    this.ws = undefined;
    ws?.close(1000, "stopped");
  }

  /** Watches a site until the returned function is called; watches are counted. */
  watch(site: string): () => void {
    const count = this.watched.get(site) ?? 0;
    this.watched.set(site, count + 1);
    if (count === 0) {
      this.toSubscribe.push(site);
      this.pump();
    }
    return () => {
      const now = (this.watched.get(site) ?? 1) - 1;
      if (now > 0) {
        this.watched.set(site, now);
        return;
      }
      this.watched.delete(site);
      this.toSubscribe = this.toSubscribe.filter((s) => s !== site);
      if (this.subscribed.delete(site) || this.inFlight === site)
        this.send({ op: "unsubscribe", site });
    };
  }

  /** F-14a: the features the server announced in `ready`; [] before it and after a close. */
  features(): string[] {
    return [...this.serverFeatures];
  }

  /**
   * F-14a: positions for a site until the returned function is called. Watches
   * the site too. Per site the client asks for the union of the pages' robots,
   * or for all when any page asks for all or the union passes 50; each page's
   * `onPose` receives only its own robots.
   */
  positions(
    site: string,
    robots: PositionRobots,
    onPose: (position: LivePosition) => void,
  ): () => void {
    const request: PositionRequest = { robots: robots === "all" ? "all" : [...robots], onPose };
    const requests = this.positionRequests.get(site) ?? new Set<PositionRequest>();
    requests.add(request);
    this.positionRequests.set(site, requests);
    const unwatch = this.watch(site);
    this.sendPositions(site);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = this.positionRequests.get(site);
      left?.delete(request);
      if (left !== undefined && left.size === 0) this.positionRequests.delete(site);
      this.sendPositions(site);
      unwatch();
    };
  }

  /** The request a site's pages add up to: "all", a sorted list, or "off" when none is left. */
  private positionUnion(site: string): "all" | "off" | string[] {
    const requests = this.positionRequests.get(site);
    if (requests === undefined || requests.size === 0) return "off";
    const union = new Set<string>();
    for (const r of requests) {
      if (r.robots === "all") return "all";
      for (const id of r.robots) union.add(id);
    }
    if (union.size > MAX_POSITION_ROBOTS) return "all";
    return [...union].sort();
  }

  /** Sends the site's position request when it changed, once the site is subscribed. */
  private sendPositions(site: string): void {
    if (!this.subscribed.has(site) || !this.serverFeatures.includes("positions")) return;
    const union = this.positionUnion(site);
    const key = Array.isArray(union) ? union.join(",") : union;
    const sent = this.positionsSent.get(site);
    if (sent === key || (sent === undefined && key === "off")) return;
    this.positionsSent.set(site, key);
    if (union === "off") this.send({ op: "positions-off", site });
    else if (union === "all") this.send({ op: "positions", site });
    else this.send({ op: "positions", site, robots: union });
  }

  /** Hands a live position to the pages that asked for its robot. */
  private deliverPose(event: ClientLiveEvent): void {
    if (event.robotId === undefined || event.pose === undefined) return;
    const requests = this.positionRequests.get(event.siteId);
    if (requests === undefined) return;
    const position: LivePosition = {
      robotId: event.robotId,
      siteId: event.siteId,
      at: Date.parse(event.at) - (event.ageMs ?? 0),
      pose: event.pose,
    };
    for (const r of requests) {
      if (r.robots === "all" || r.robots.includes(event.robotId)) r.onPose(position);
    }
  }

  private connect(): void {
    if (this.stopped) return;
    const context = this.opts.context();
    if (context === null) return this.retry(MAX_BACKOFF_MS);
    const url =
      this.opts.url?.(context) ??
      `wss://${window.location.host}/v1/live?context=${encodeURIComponent(context)}`;
    let ws: WebSocket;
    try {
      ws = new this.WS(url);
    } catch {
      return this.retry();
    }
    this.ws = ws;
    this.resetSubscriptions();
    ws.onmessage = (e: MessageEvent) => {
      if (this.ws === ws) this.onMessage(e.data);
    };
    ws.onclose = (e: CloseEvent) => {
      if (this.ws === ws) {
        this.ws = undefined;
        this.onClose(e.code);
      }
    };
  }

  /** Forgets the per-socket subscription state; `ready` subscribes the watched sites again. */
  private resetSubscriptions(): void {
    this.ready = false;
    this.serverFeatures = [];
    this.positionsSent.clear();
    this.connection += 1;
    this.subscribed.clear();
    this.toSubscribe = [];
    this.inFlight = undefined;
  }

  /** Sends the next subscribe once the previous one has been answered. */
  private pump(): void {
    if (!this.ready || this.inFlight !== undefined) return;
    const site = this.toSubscribe.shift();
    if (site === undefined) return;
    this.inFlight = site;
    this.send({ op: "subscribe", site });
  }

  /** The answer to the subscribe in flight arrived. */
  private answered(site: string): void {
    if (this.inFlight === site) this.inFlight = undefined;
    this.pump();
  }

  private send(
    message:
      | { op: "subscribe" | "unsubscribe" | "positions-off"; site: string }
      | { op: "positions"; site: string; robots?: string[] },
  ): void {
    const ws = this.ws;
    if (ws !== undefined && ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  }

  private onMessage(data: unknown): void {
    let value: unknown;
    try {
      value = JSON.parse(String(data));
    } catch {
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const m = value as ServerMessage;
    const site = typeof m.site === "string" ? m.site : undefined;
    switch (m.type) {
      case "ready":
        this.failures = 0;
        this.backoffMs = MIN_BACKOFF_MS;
        this.ready = true;
        this.serverFeatures = Array.isArray(m.features)
          ? m.features.filter((f): f is string => typeof f === "string")
          : [];
        this.toSubscribe = [...this.watched.keys()];
        this.opts.onStatus?.("live");
        this.pump();
        return;
      case "subscribed":
        if (site !== undefined && this.watched.has(site)) {
          this.subscribed.add(site);
          this.invalidateSite(site);
          this.opts.onSiteReload?.(site);
          this.sendPositions(site);
        }
        if (site !== undefined) this.answered(site);
        return;
      // F-14a: a position request in force, or refused because the site is not
      // subscribed (a race with a revoke). Never an answer to a subscribe.
      case "positions":
        return;
      case "positions-refused":
        if (site !== undefined) {
          this.logOnce(
            `positions-refused:${this.connection}:${site}`,
            `live positions refused for site ${site}`,
          );
        }
        return;
      case "refused":
        if (site !== undefined) {
          // A site unwatched while its check ran is answered "cancelled", even
          // if it is watched again since: that is no refusal, and the queued
          // subscribe that follows answers it.
          if (this.watched.has(site) && m.reason !== "cancelled") {
            this.logOnce(`refused:${site}`, `live updates refused for site ${site}`);
          }
          this.answered(site);
        }
        return;
      case "revoked":
        if (site !== undefined) {
          this.subscribed.delete(site);
          // The server dropped the site's position request with it.
          this.positionsSent.delete(site);
          this.invalidateSite(site);
          this.opts.onSiteReload?.(site);
        }
        return;
      case "resync":
        for (const s of this.watched.keys()) this.invalidateSite(s);
        this.opts.onSiteReload?.(null);
        return;
      default: {
        const event = parseLiveEventClient(value);
        // Only the registry's queries: events can arrive several times a second.
        if (event === null || !this.subscribed.has(event.siteId)) return;
        // F-14a: positions go to the pages that asked, never to query invalidation.
        if (event.type === "robot.pose") return this.deliverPose(event);
        for (const key of this.opts.registry?.[event.type]?.(event) ?? []) {
          void this.opts.queryClient.invalidateQueries({ queryKey: key });
        }
      }
    }
  }

  private onClose(code: number): void {
    this.resetSubscriptions();
    this.opts.onStatus?.("paused");
    if (this.stopped) return;
    switch (code) {
      case LIVE_CLOSE.sessionChanged:
        (this.opts.reload ?? (() => navigation.reload()))();
        return;
      case LIVE_CLOSE.wrongAuthority:
      case LIVE_CLOSE.badMessage:
        this.logOnce(`close:${code}`, `live updates stopped (close ${code})`);
        return;
      case LIVE_CLOSE.unauthenticated:
        this.probe();
        return this.retry(MAX_BACKOFF_MS);
      case LIVE_CLOSE.tooManySockets:
        return this.retry(MAX_BACKOFF_MS);
      default:
        this.failures += 1;
        if (this.failures >= PROBE_AFTER_FAILURES) {
          this.failures = 0;
          this.probe();
        }
        return this.retry();
    }
  }

  /** Asks `/v1/me` with this tab's context: the REST handling signs out or reloads. */
  private probe(): void {
    void this.opts.queryClient.refetchQueries({ queryKey: ["me"] });
  }

  private retry(fixedMs?: number): void {
    if (this.stopped || this.timer) return;
    let delay = fixedMs;
    if (delay === undefined) {
      const base = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
      delay = Math.round(base * (0.5 + (this.opts.random ?? Math.random)() * 0.5));
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.connect();
    }, delay);
  }

  private invalidateSite(site: string): void {
    void this.opts.queryClient.invalidateQueries({ queryKey: liveSiteKey(site) });
  }

  private logOnce(key: string, message: string): void {
    if (this.logged.has(key)) return;
    this.logged.add(key);
    (this.opts.log ?? ((m: string) => console.warn(m)))(message);
  }
}
