/**
 * The live hub (F-09): the open sockets of this `api` process, and the one
 * subscription to the `LiveBus` that feeds them. Each event goes only to
 * sockets of the event's tenant that hold an authorized subscription to the
 * event's site. The hub also closes the sockets of a session `api` ends
 * (logout, a replacing sign-in, a member's suspension or removal).
 *
 * Positions (F-14a, ADR-0011 F-14a amendment): a `robot.pose` goes only to
 * sockets that asked for the site's positions (all robots, or a list), found
 * through a per-site index so a position never loops over every socket. While
 * a socket has more than 256 KiB unsent, positions for it are skipped; they
 * never close it. Every 60 s one `live.stats` line counts them.
 */
import type { WebSocket } from "@fastify/websocket";
import { LIVE_CLOSE, type LiveBus, type LiveEvent } from "@humanagi/shared/live";
import type { ServerMessage } from "./protocol.js";

/** A socket whose buffered output exceeds this is too slow, and is closed. */
export const MAX_BUFFERED_BYTES = 1024 * 1024;
/** F-14a: above this much unsent output, positions for a socket are skipped (never closing it). */
export const POSITION_SKIP_BYTES = 256 * 1024;
/** F-14a: how often `live.stats` is logged. */
export const LIVE_STATS_MS = 60_000;

export interface LiveSocket {
  ws: WebSocket;
  idHash: Buffer;
  tenantId: string;
  personId: string;
  /** The upgrade request's ID, for logs. */
  requestId?: string;
  /** Sites with an authorized subscription. */
  sites: Set<string>;
  /** F-14a: per subscribed site, the robots whose positions it asked for, or "all". */
  positions?: Map<string, Set<string> | "all">;
}

/**
 * A socket still being checked: it counts toward its session's cap, and a
 * session close made meanwhile cancels it, so it is refused instead of
 * registered after the close.
 */
export interface Reservation {
  idHash: Buffer;
  tenantId?: string;
  personId?: string;
  /** The hub's `closePerson` count when the reservation was made. */
  closeSeq: number;
  cancelled: boolean;
}

export interface HubLog {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export class LiveHub {
  private readonly sockets = new Set<LiveSocket>();
  private readonly pending = new Set<Reservation>();
  /** Counts `closePerson` calls; with `personClosedAt`, it reaches reservations made before their person was known. */
  private closeSeq = 0;
  private readonly personClosedAt = new Map<string, number>();
  private unsubscribe: (() => void) | undefined;
  /** F-14a: tenant/site → sockets with a position request for that site. */
  private readonly positionIndex = new Map<string, Set<LiveSocket>>();
  private readonly counts = { received: 0, sent: 0, skippedSlow: 0 };
  private statsTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly bus: LiveBus,
    private readonly log: HubLog,
  ) {}

  start(statsMs = LIVE_STATS_MS): void {
    this.unsubscribe ??= this.bus.subscribe(
      (event) => this.route(event),
      () => this.resyncAll(),
    );
    this.statsTimer ??= setInterval(() => this.logStats(), statsMs);
    this.statsTimer.unref();
  }

  /** Holds a slot for a socket from before its first check until it is added or refused. */
  reserve(idHash: Buffer): Reservation {
    const r: Reservation = { idHash, closeSeq: this.closeSeq, cancelled: false };
    this.pending.add(r);
    return r;
  }

  /**
   * Records whose socket a reservation is, once its session is read. A
   * `closePerson` for that person since the reservation was made cancels it:
   * the close may have landed while the session was still being read.
   */
  identify(r: Reservation, tenantId: string, personId: string): void {
    r.tenantId = tenantId;
    r.personId = personId;
    const closedAt = this.personClosedAt.get(personKey(tenantId, personId));
    if (closedAt !== undefined && closedAt > r.closeSeq) r.cancelled = true;
  }

  release(r: Reservation): void {
    this.pending.delete(r);
    // Only pending reservations can need the record of past closes.
    if (this.pending.size === 0) this.personClosedAt.clear();
  }

  add(socket: LiveSocket): void {
    this.sockets.add(socket);
  }

  remove(socket: LiveSocket): void {
    this.sockets.delete(socket);
    for (const site of [...(socket.positions?.keys() ?? [])]) this.clearPositions(socket, site);
  }

  /**
   * F-14a: from now on, send this socket the positions of `site` (a site it
   * holds a granted subscription to; the route checks that): of the listed
   * robots, or of all. Replaces an earlier request for the site.
   */
  setPositions(socket: LiveSocket, site: string, robots: readonly string[] | "all"): void {
    socket.positions ??= new Map();
    socket.positions.set(site, robots === "all" ? "all" : new Set(robots));
    const key = siteKey(socket.tenantId, site);
    let set = this.positionIndex.get(key);
    if (!set) this.positionIndex.set(key, (set = new Set()));
    set.add(socket);
  }

  /** F-14a: stops this socket's positions for `site` (positions-off, unsubscribe, revoke, close). */
  clearPositions(socket: LiveSocket, site: string): void {
    if (!socket.positions?.delete(site)) return;
    const key = siteKey(socket.tenantId, site);
    const set = this.positionIndex.get(key);
    set?.delete(socket);
    if (set?.size === 0) this.positionIndex.delete(key);
  }

  /** Open and reserved sockets of one session. */
  countSession(idHash: Buffer): number {
    let n = 0;
    for (const s of this.sockets) if (s.idHash.equals(idHash)) n += 1;
    for (const r of this.pending) if (r.idHash.equals(idHash)) n += 1;
    return n;
  }

  send(socket: LiveSocket, message: ServerMessage | LiveEvent): void {
    this.sendRaw(socket, JSON.stringify(message));
  }

  /** Sends an already serialised message, so an event is serialised once, not once per socket. */
  private sendRaw(socket: LiveSocket, payload: string): void {
    if (socket.ws.readyState !== socket.ws.OPEN) return;
    if (socket.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.log.warn(
        {
          event: "live.too_slow",
          request_id: socket.requestId,
          tenant_id: socket.tenantId,
          person_id: socket.personId,
        },
        "live socket too slow",
      );
      socket.ws.close(LIVE_CLOSE.tooSlow, "too slow");
      return;
    }
    socket.ws.send(payload);
  }

  /** Closes the sockets of a session that `api` ended. */
  closeSession(idHash: Buffer): void {
    for (const r of this.pending) if (r.idHash.equals(idHash)) r.cancelled = true;
    for (const s of [...this.sockets]) {
      if (s.idHash.equals(idHash)) s.ws.close(LIVE_CLOSE.unauthenticated, "session ended");
    }
  }

  /** Closes the sockets of a person whose sessions in a tenant `api` ended. */
  closePerson(tenantId: string, personId: string): void {
    if (this.pending.size > 0) {
      this.closeSeq += 1;
      this.personClosedAt.set(personKey(tenantId, personId), this.closeSeq);
    }
    for (const r of this.pending) {
      if (r.tenantId === tenantId && r.personId === personId) r.cancelled = true;
    }
    for (const s of [...this.sockets]) {
      if (s.tenantId === tenantId && s.personId === personId) {
        s.ws.close(LIVE_CLOSE.unauthenticated, "session ended");
      }
    }
  }

  /** Closes every socket (server shutdown). */
  closeAll(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = undefined;
    for (const s of [...this.sockets]) s.ws.close(LIVE_CLOSE.goingAway, "server shutting down");
  }

  private route(event: LiveEvent): void {
    if (event.type === "robot.pose") return this.routePose(event);
    let payload: string | undefined;
    for (const s of [...this.sockets]) {
      if (s.tenantId === event.tenantId && s.sites.has(event.siteId)) {
        payload ??= JSON.stringify(event);
        this.sendRaw(s, payload);
      }
    }
  }

  /** F-14a: a position goes only to the sockets that asked for it, skipped for slow ones. */
  private routePose(event: LiveEvent): void {
    this.counts.received += 1;
    const set = this.positionIndex.get(siteKey(event.tenantId, event.siteId));
    if (!set) return;
    let payload: string | undefined;
    for (const s of [...set]) {
      if (s.tenantId !== event.tenantId || !s.sites.has(event.siteId)) continue;
      const wanted = s.positions?.get(event.siteId);
      if (wanted === undefined) continue;
      if (wanted !== "all" && (event.robotId === undefined || !wanted.has(event.robotId))) continue;
      if (s.ws.readyState !== s.ws.OPEN) continue;
      if (s.ws.bufferedAmount > POSITION_SKIP_BYTES) {
        this.counts.skippedSlow += 1;
        continue;
      }
      payload ??= JSON.stringify(event);
      s.ws.send(payload);
      this.counts.sent += 1;
    }
  }

  /** The counts since the last line, and the sockets with a position request now. */
  stats(): { received: number; sent: number; skippedSlow: number; positionSockets: number } {
    const sockets = new Set<LiveSocket>();
    for (const set of this.positionIndex.values()) for (const s of set) sockets.add(s);
    return { ...this.counts, positionSockets: sockets.size };
  }

  private logStats(): void {
    const s = this.stats();
    this.log.info(
      {
        event: "live.stats",
        positions_received: s.received,
        positions_sent: s.sent,
        positions_skipped_slow: s.skippedSlow,
        position_sockets: s.positionSockets,
      },
      "live stats",
    );
    this.counts.received = 0;
    this.counts.sent = 0;
    this.counts.skippedSlow = 0;
  }

  private resyncAll(): void {
    this.log.warn(
      { event: "live.gap" },
      "live events may have been lost; asking clients to reload",
    );
    for (const s of [...this.sockets]) this.send(s, { type: "resync" });
  }
}

function siteKey(tenantId: string, site: string): string {
  return `${tenantId}/${site}`;
}

function personKey(tenantId: string, personId: string): string {
  return `${tenantId}/${personId}`;
}
