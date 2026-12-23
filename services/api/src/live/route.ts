/**
 * `GET /v1/live` (F-09): the console's WebSocket for live events.
 *
 * Before the upgrade, only the cross-site check runs: a browser sends `Origin`
 * on every WebSocket upgrade, and the session cookie alone must not let
 * another site open a socket (this extends ADR-0039's guard on
 * state-changing routes). A refusal there is an HTTP 403, which a browser
 * shows only as close code 1006, and a cross-site page needs no explanation.
 *
 * After the upgrade, the session, authority, tab context and socket limit are
 * checked, and each failure closes with its own code (`LIVE_CLOSE`), so the
 * console can react. A re-check every 30 s drops revoked sites and closes
 * ended sessions; the hub closes sockets at once when `api` itself ends a
 * session.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "@fastify/websocket";
import { canAtSite, isTenantRole, type Grant } from "@humanagi/shared/access";
import { LIVE_CLOSE } from "@humanagi/shared/live";
import { checkSession } from "../auth/authenticate.js";
import { hashSessionId, SESSION_COOKIE } from "../auth/session.js";
import type { Lifetimes } from "../config.js";
import type { Db, Query } from "../db/index.js";
import { problem, sendProblem } from "../plugins/problem.js";
import type { LiveHub, LiveSocket } from "./hub.js";
import { LIVE_FEATURES, parseClientMessage } from "./protocol.js";

export const MAX_SOCKETS_PER_SESSION = 8;
export const MAX_SITES_PER_SOCKET = 50;
export const MAX_QUEUED_MESSAGES = 10;
export const MAX_MESSAGE_BYTES = 4096;

export interface LiveTimings {
  /** The session and grant re-check (default 30 s). */
  recheckMs: number;
  /** Server pings (default 25 s); a socket that did not answer the last one is terminated. */
  pingMs: number;
  /** How long a pong may take (default 10 s). */
  pongTimeoutMs: number;
}

export const DEFAULT_LIVE_TIMINGS: LiveTimings = {
  recheckMs: 30_000,
  pingMs: 25_000,
  pongTimeoutMs: 10_000,
};

export type LiveDb = Pick<
  Db,
  "tx" | "sessionGet" | "sessionDelete" | "tenantSummary" | "platformGrantOf"
>;

export interface LiveRouteOptions {
  db: LiveDb;
  hub: LiveHub;
  publicOrigin: string;
  lifetimes: Lifetimes;
  now: () => Date;
  timings?: Partial<LiveTimings>;
}

/** Why the upgrade is cross-site, or null when it comes from the console's own origin. */
export function liveCrossSite(request: FastifyRequest, publicOrigin: string): string | null {
  if (request.headers["origin"] !== publicOrigin) return "origin";
  const site = request.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin") return "sec-fetch-site";
  return null;
}

export function liveRoutes(opts: LiveRouteOptions) {
  const timings = { ...DEFAULT_LIVE_TIMINGS, ...opts.timings };
  const { db, hub } = opts;

  return function plugin(app: FastifyInstance): Promise<void> {
    app.get(
      "/v1/live",
      {
        websocket: true,
        config: { auth: "public", audit: "none" },
        preValidation: async (request, reply) => {
          const why = liveCrossSite(request, opts.publicOrigin);
          if (why !== null) {
            request.log.info(
              { event: "live.cross_site_refused", check: why },
              "cross-site live upgrade refused",
            );
            await sendProblem(reply, problem("cross-site", request.id));
          }
        },
      },
      // The promise is returned and caught: a database error must close this
      // socket, never become an unhandled rejection that ends the process.
      (ws: WebSocket, request: FastifyRequest) =>
        accept(ws, request).catch((err: unknown) => {
          request.log.warn({ err, event: "live.failed" }, "live socket failed");
          if (ws.readyState === ws.OPEN) ws.close(LIVE_CLOSE.serverError, "server error");
        }),
    );
    return Promise.resolve();
  };

  /** Deletes an ended session and closes all of its sockets, as `endSession` does. */
  async function endSessionNow(idHash: Buffer): Promise<void> {
    await db.sessionDelete(idHash);
    hub.closeSession(idHash);
  }

  async function accept(ws: WebSocket, request: FastifyRequest): Promise<void> {
    const log = request.log;
    // Filled in as the checks learn them, so a refusal names whom it refused.
    const ids: { tenant_id?: string; person_id?: string } = {};
    const close = (code: number, reason: string): void => {
      log.info({ event: "live.refused", code, reason, ...ids }, "live socket closed");
      ws.close(code, reason);
    };
    // Messages that arrive while the checks run wait; more than the queue limit is refused.
    const early: string[] = [];
    let earlyOverflow = false;
    ws.on("message", onEarly);
    function onEarly(data: unknown): void {
      if (early.length < MAX_QUEUED_MESSAGES) early.push(String(data));
      else earlyOverflow = true;
    }

    const cookie = request.cookies[SESSION_COOKIE];
    if (cookie === undefined || cookie === "")
      return close(LIVE_CLOSE.unauthenticated, "no session");
    const idHash = hashSessionId(cookie);
    // The cap counts sockets still being checked, so parallel upgrades count each other.
    if (hub.countSession(idHash) >= MAX_SOCKETS_PER_SESSION) {
      return close(LIVE_CLOSE.tooManySockets, "too many sockets");
    }
    const reservation = hub.reserve(idHash);
    let socket: LiveSocket;
    let personId: string;
    let tenantId: string;
    try {
      const checked = await checkSession(db, idHash, opts.now(), opts.lifetimes);
      if (checked.kind === "ended") {
        if (checked.deleteIdHash) await endSessionNow(checked.deleteIdHash);
        return close(LIVE_CLOSE.unauthenticated, "session ended");
      }
      const { row } = checked;
      ids.person_id = row.personId;
      if (row.authority !== "tenant" || row.tenantId === null) {
        return close(LIVE_CLOSE.wrongAuthority, "not a tenant session");
      }
      tenantId = row.tenantId;
      personId = row.personId;
      ids.tenant_id = tenantId;
      ids.person_id = personId;
      hub.identify(reservation, tenantId, personId);
      const context = (request.query as Record<string, unknown>)["context"];
      if (context !== `tenant:${tenantId}`)
        return close(LIVE_CLOSE.sessionChanged, "session changed");
      if (ws.readyState !== ws.OPEN) return;
      if (earlyOverflow) return close(LIVE_CLOSE.badMessage, "too many messages");
      // A logout, another sign-in, a suspension or a removal may have ended the session during the checks.
      if (reservation.cancelled) return close(LIVE_CLOSE.unauthenticated, "session ended");
      socket = { ws, idHash, tenantId, personId, requestId: request.id, sites: new Set() };
      hub.add(socket);
    } finally {
      hub.release(reservation);
    }
    const logBase = { tenant_id: tenantId, person_id: personId };
    log.info({ event: "live.connected", ...logBase }, "live socket connected");

    const ctx = {
      tenantId,
      requestId: request.id,
      personId,
      actor: { kind: "person" as const },
    };
    const readGrants = async (q: Query): Promise<Grant[]> => {
      const rows = await q.query<{ role: string; site_id: string | null }>(
        "SELECT role, site_id FROM app.current_grants()",
      );
      return rows.flatMap((r) =>
        isTenantRole(r.role) ? [{ role: r.role, siteId: r.site_id }] : [],
      );
    };

    const subscribe = async (site: string): Promise<void> => {
      if (socket.sites.has(site)) return hub.send(socket, { type: "subscribed", site });
      if (socket.sites.size >= MAX_SITES_PER_SOCKET) {
        return hub.send(socket, { type: "refused", site, reason: "limit" });
      }
      const allowed = await db.tx(ctx, async (q) => {
        if (!canAtSite(await readGrants(q), "fleet.view", site)) return false;
        // Row-level security limits this to the tenant: another tenant's site does not exist here.
        const exists = await q.query("SELECT 1 AS one FROM app.sites WHERE id = $1", [site]);
        return exists.length > 0;
      });
      if (ws.readyState !== ws.OPEN) return;
      if (cancelled) {
        // Unsubscribed while it was checked: the client still waits for an answer.
        cancelled = false;
        return hub.send(socket, { type: "refused", site, reason: "cancelled" });
      }
      if (allowed) {
        socket.sites.add(site);
        hub.send(socket, { type: "subscribed", site });
      } else {
        hub.send(socket, { type: "refused", site, reason: "forbidden" });
      }
    };

    // One subscribe check at a time; at most MAX_QUEUED_MESSAGES wait. A
    // subscribe for a site already subscribed, queued or being checked adds no work.
    const queue: string[] = [];
    let inFlight: string | undefined;
    let cancelled = false;
    let busy = false;
    const drain = async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        for (let site = queue.shift(); site !== undefined; site = queue.shift()) {
          if (ws.readyState !== ws.OPEN) return;
          inFlight = site;
          await subscribe(site);
          inFlight = undefined;
        }
      } catch (err) {
        // The client waits for an answer that will not come: a reconnect
        // subscribes again and reloads.
        log.warn({ err, event: "live.subscribe_failed", ...logBase }, "live subscribe failed");
        close(LIVE_CLOSE.serverError, "subscribe failed");
      } finally {
        inFlight = undefined;
        cancelled = false;
        busy = false;
      }
    };
    const onMessage = (data: unknown): void => {
      if (ws.readyState !== ws.OPEN) return;
      const message = parseClientMessage(String(data));
      if (message === null) return close(LIVE_CLOSE.badMessage, "bad message");
      const { site } = message;
      // F-14a: positions ride on a granted site subscription.
      if (message.op === "positions") {
        if (!socket.sites.has(site)) {
          return hub.send(socket, { type: "positions-refused", site, reason: "not-subscribed" });
        }
        hub.setPositions(socket, site, message.robots ?? "all");
        return hub.send(socket, { type: "positions", site });
      }
      if (message.op === "positions-off") return hub.clearPositions(socket, site);
      if (message.op === "unsubscribe") {
        socket.sites.delete(site);
        hub.clearPositions(socket, site);
        const i = queue.indexOf(site);
        if (i >= 0) queue.splice(i, 1);
        if (site === inFlight) cancelled = true;
        return;
      }
      if (socket.sites.has(site)) return hub.send(socket, { type: "subscribed", site });
      if (site === inFlight || queue.includes(site)) return;
      if (queue.length >= MAX_QUEUED_MESSAGES)
        return close(LIVE_CLOSE.badMessage, "too many messages");
      queue.push(site);
      void drain();
    };
    ws.off("message", onEarly);
    ws.on("message", onMessage);

    // The re-check: the same session checks as the upgrade, then the grants.
    const recheck = async (): Promise<void> => {
      const again = await checkSession(db, idHash, opts.now(), opts.lifetimes);
      if (
        again.kind === "ended" ||
        again.row.authority !== "tenant" ||
        again.row.tenantId !== tenantId
      ) {
        if (again.kind === "ended" && again.deleteIdHash) await endSessionNow(again.deleteIdHash);
        return close(LIVE_CLOSE.unauthenticated, "session ended");
      }
      if (socket.sites.size === 0) return;
      // Only sites held before the grants are read: a site subscribed during
      // the read was checked against grants at least as new as these.
      const held = [...socket.sites];
      const g = await db.tx(ctx, readGrants);
      for (const site of held) {
        if (socket.sites.has(site) && !canAtSite(g, "fleet.view", site)) {
          socket.sites.delete(site);
          hub.clearPositions(socket, site);
          hub.send(socket, { type: "revoked", site });
        }
      }
    };
    // A tick is skipped while the last re-check still runs (a slow database).
    let rechecking = false;
    const recheckTimer = setInterval(() => {
      if (rechecking) return;
      rechecking = true;
      // Fails closed: a socket that cannot be re-checked might keep a revoked site.
      recheck()
        .catch((err: unknown) => {
          log.warn({ err, event: "live.recheck_failed", ...logBase }, "live re-check failed");
          close(LIVE_CLOSE.serverError, "re-check failed");
        })
        .finally(() => {
          rechecking = false;
        });
    }, timings.recheckMs);

    // Heartbeat: a socket that does not answer a ping in time is terminated.
    let pongTimer: NodeJS.Timeout | undefined;
    ws.on("pong", () => {
      if (pongTimer) clearTimeout(pongTimer);
      pongTimer = undefined;
    });
    const pingTimer = setInterval(() => {
      if (pongTimer) return;
      ws.ping();
      pongTimer = setTimeout(() => ws.terminate(), timings.pongTimeoutMs);
    }, timings.pingMs);

    ws.on("close", (code: number, reason: Buffer) => {
      queue.length = 0;
      clearInterval(recheckTimer);
      clearInterval(pingTimer);
      if (pongTimer) clearTimeout(pongTimer);
      hub.remove(socket);
      log.info(
        { event: "live.closed", code, reason: reason.toString(), ...logBase },
        "live socket closed",
      );
    });

    hub.send(socket, { type: "ready", features: LIVE_FEATURES });
    for (const data of early) onMessage(data);
  }
}
