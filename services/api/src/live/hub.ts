/**
 * The live hub (F-09): the open sockets of this `api` process, and the one
 * subscription to the `LiveBus` that feeds them. Each event goes only to
 * sockets of the event's tenant that hold an authorized subscription to the
 * event's site. The hub also closes the sockets of a session `api` ends
 * (logout, a replacing sign-in, a member's suspension or removal).
 */
import type { WebSocket } from "@fastify/websocket";
import { LIVE_CLOSE, type LiveBus, type LiveEvent } from "@humanagi/shared/live";
import type { ServerMessage } from "./protocol.js";

/** A socket whose buffered output exceeds this is too slow, and is closed. */
export const MAX_BUFFERED_BYTES = 1024 * 1024;

export interface LiveSocket {
  ws: WebSocket;
  idHash: Buffer;
  tenantId: string;
  personId: string;
  /** The upgrade request's ID, for logs. */
  requestId?: string;
  /** Sites with an authorized subscription. */
  sites: Set<string>;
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

  constructor(
    private readonly bus: LiveBus,
    private readonly log: HubLog,
  ) {}

  start(): void {
    this.unsubscribe ??= this.bus.subscribe(
      (event) => this.route(event),
      () => this.resyncAll(),
    );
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
  }

  /** Open and reserved sockets of one session. */
  countSession(idHash: Buffer): number {
    let n = 0;
    for (const s of this.sockets) if (s.idHash.equals(idHash)) n += 1;
    for (const r of this.pending) if (r.idHash.equals(idHash)) n += 1;
    return n;
  }

  send(socket: LiveSocket, message: ServerMessage | LiveEvent): void {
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
    socket.ws.send(JSON.stringify(message));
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
    for (const s of [...this.sockets]) s.ws.close(LIVE_CLOSE.goingAway, "server shutting down");
  }

  private route(event: LiveEvent): void {
    for (const s of [...this.sockets]) {
      if (s.tenantId === event.tenantId && s.sites.has(event.siteId)) this.send(s, event);
    }
  }

  private resyncAll(): void {
    this.log.warn(
      { event: "live.gap" },
      "live events may have been lost; asking clients to reload",
    );
    for (const s of [...this.sockets]) this.send(s, { type: "resync" });
  }
}

function personKey(tenantId: string, personId: string): string {
  return `${tenantId}/${personId}`;
}
