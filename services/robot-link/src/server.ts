/**
 * The robot-facing gRPC server (F-08 §5, §6): mutual TLS 1.3 against the robot
 * CA, the identity and current-certificate check at stream open, one stream per
 * robot (R10, the newest wins), and the 30 s presence lease renewal.
 */
import { Server, ServerCredentials, status, type ServerDuplexStream } from "@grpc/grpc-js";
import { RobotLinkService, type Envelope } from "@humanagi/proto";
import { LINK_KEEPALIVE } from "@humanagi/robot-identity/tls";
import type { Logger } from "@humanagi/shared";
import type { CommandAck } from "@humanagi/proto";
import type { CacheListener, CertificateCache } from "@humanagi/robot-identity/cache";
import { BadIdentity, peerIdentity } from "@humanagi/robot-identity/peer";
import { Connection, type ConnectionDeps } from "./connection.js";
import type { EventSink } from "./events.js";
import type { PresenceSink } from "./presence.js";
import type { Stats } from "./stats.js";

export interface LinkServerDeps {
  credentials: ServerCredentials;
  cache: CertificateCache;
  presence: PresenceSink;
  /** Where each stream's events go (F-46). */
  events: EventSink;
  stats: Stats;
  log: Logger;
  helloTimeoutMs?: number;
  renewMs?: number;
  /** Server options over the shared keepalive values (tests shorten them). */
  serverOptions?: Record<string, number>;
  /** The command path (F-08 §7): told when a stream is ready and of each answer. */
  commands?: { ready(c: Connection): void; ack(c: Connection, ack: CommandAck): void };
  /**
   * F-18a: deliveries (told when a stream is ready and of each answer), map
   * registries, and dispatched runs (snapshots and events).
   */
  dispatch?: Pick<ConnectionDeps, "onDeliveryAck" | "onRegistry" | "onSnapshot" | "onEvent"> & {
    ready(c: Connection): void;
  };
}

const robotKey = (tenantId: string, robotId: string): string => `${tenantId}/${robotId}`;

export class LinkServer implements CacheListener {
  private server: Server | undefined;
  private readonly connections = new Map<string, Connection>();
  private renewTimer: NodeJS.Timeout | undefined;
  private accepting = true;

  constructor(private readonly deps: LinkServerDeps) {
    deps.cache.setListener(this);
  }

  async listen(port: number, host = "0.0.0.0"): Promise<number> {
    const server = new Server({ ...LINK_KEEPALIVE.server, ...this.deps.serverOptions });
    server.addService(RobotLinkService, {
      connect: (call: ServerDuplexStream<Envelope, Envelope>) => this.onStream(call),
    });
    this.server = server;
    const bound = await new Promise<number>((resolve, reject) =>
      server.bindAsync(`${host}:${port}`, this.deps.credentials, (err, p) =>
        err ? reject(err) : resolve(p),
      ),
    );
    this.renewTimer = setInterval(() => this.renewAll(), this.deps.renewMs ?? 30_000);
    this.renewTimer.unref();
    return bound;
  }

  /** The current connection of a robot, if any. */
  connection(tenantId: string, robotId: string): Connection | undefined {
    return this.connections.get(robotKey(tenantId, robotId));
  }

  /** Every current connection (the telemetry sampler and pose publisher read their poses). */
  allConnections(): IterableIterator<Connection> {
    return this.connections.values();
  }

  connectionCount(): number {
    return this.connections.size;
  }

  /** Graceful stop: no new streams, then every stream closed with UNAVAILABLE. */
  async close(): Promise<void> {
    this.accepting = false;
    clearInterval(this.renewTimer);
    for (const c of [...this.connections.values()]) {
      c.close("shutdown", status.UNAVAILABLE, "robot-link is stopping");
    }
    const server = this.server;
    if (!server) return;
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => {
        server.forceShutdown();
        resolve();
      }, 2_000);
      server.tryShutdown(() => {
        clearTimeout(force);
        resolve();
      });
    });
  }

  // CacheListener --------------------------------------------------------------

  revalidate(reason?: "loaded" | "failed" | "stale"): void {
    for (const c of [...this.connections.values()]) {
      const refusal = this.deps.cache.check(
        c.identity.tenantId,
        c.identity.robotId,
        c.identity.fingerprint,
      );
      if (refusal) {
        c.close(refusal, status.UNAUTHENTICATED, "certificate no longer accepted");
        continue;
      }
      // After a successful load, a robot moved to another site (F-07 keeps its
      // certificate) takes its presence and events there (F-08 §5).
      if (reason !== "loaded") continue;
      const site = this.deps.cache.entry(c.identity.tenantId, c.identity.robotId)?.siteId;
      if (site === undefined || site === c.siteId) continue;
      const from = c.siteId;
      c.moveTo(site);
      c.log.info(
        { event: "robot_link.site_changed", from_site_id: from, site_id: site },
        "robot moved",
      );
      this.deps.presence.moved(c.target, from);
    }
  }

  connectedFingerprints(): Iterable<string> {
    return [...this.connections.values()].map((c) => c.identity.fingerprint);
  }

  // Streams --------------------------------------------------------------------

  private refuse(
    call: ServerDuplexStream<Envelope, Envelope>,
    reason: string,
    extra: Record<string, unknown>,
  ): void {
    this.deps.stats.inc(`refusals.${reason}`);
    this.deps.log.warn({ event: "robot_link.refused", reason, ...extra }, "robot refused");
    call.emit("error", { code: status.UNAUTHENTICATED, details: "robot not accepted" });
  }

  private onStream(call: ServerDuplexStream<Envelope, Envelope>): void {
    const peer = call.getPeer();
    if (!this.accepting) {
      call.emit("error", { code: status.UNAVAILABLE, details: "robot-link is stopping" });
      return;
    }
    let identity;
    try {
      identity = peerIdentity(call.getAuthContext?.()?.sslPeerCertificate?.raw);
    } catch (err) {
      const message = err instanceof BadIdentity ? err.message : "identity check failed";
      this.refuse(call, "bad_identity", { detail: message, peer });
      return;
    }
    const refusal = this.deps.cache.check(
      identity.tenantId,
      identity.robotId,
      identity.fingerprint,
    );
    const entry = this.deps.cache.entry(identity.tenantId, identity.robotId);
    if (refusal || !entry) {
      this.refuse(call, refusal ?? "not_current", {
        tenant_id: identity.tenantId,
        robot_id: identity.robotId,
        fingerprint_prefix: identity.fingerprint.slice(0, 12),
        peer,
      });
      return;
    }
    this.deps.cache.noteConnected(identity.fingerprint);

    const connection = new Connection(call, identity, entry.siteId, {
      presence: this.deps.presence,
      events: this.deps.events,
      stats: this.deps.stats,
      log: this.deps.log,
      ...(this.deps.helloTimeoutMs === undefined
        ? {}
        : { helloTimeoutMs: this.deps.helloTimeoutMs }),
      onEnd: (c, reason) => this.onEnd(c, reason),
      ...(this.deps.commands
        ? { onAck: (c: Connection, ack: CommandAck) => this.deps.commands?.ack(c, ack) }
        : {}),
      onReady: (c: Connection) => {
        this.deps.commands?.ready(c);
        this.deps.dispatch?.ready(c);
      },
      ...(this.deps.dispatch
        ? {
            ...(this.deps.dispatch.onDeliveryAck
              ? { onDeliveryAck: this.deps.dispatch.onDeliveryAck }
              : {}),
            ...(this.deps.dispatch.onRegistry ? { onRegistry: this.deps.dispatch.onRegistry } : {}),
            ...(this.deps.dispatch.onSnapshot ? { onSnapshot: this.deps.dispatch.onSnapshot } : {}),
            ...(this.deps.dispatch.onEvent ? { onEvent: this.deps.dispatch.onEvent } : {}),
          }
        : {}),
    });
    // R10: the new stream registers first, then the old one is closed.
    const k = robotKey(identity.tenantId, identity.robotId);
    const previous = this.connections.get(k);
    this.connections.set(k, connection);
    previous?.close("replaced", status.ABORTED, "replaced by a newer stream");
    this.deps.stats.inc("connects");
    connection.log.info({ event: "robot_link.connected", peer }, "robot connected");
    connection.start();
  }

  private onEnd(c: Connection, reason: string): void {
    const k = robotKey(c.identity.tenantId, c.identity.robotId);
    const current = this.connections.get(k) === c;
    if (current) this.connections.delete(k);
    // A replaced stream leaves presence to its successor. A current stream writes
    // its close whether or not it became ready: a snapshot it sent before its
    // ClockProbe set connected = true (F-45 F45-D11).
    if (current) this.deps.presence.disconnected(c.target);
    this.deps.stats.inc(`disconnects.${reason}`);
    c.log.info(
      { event: "robot_link.disconnected", reason, bodies: c.bodyCounts() },
      "robot disconnected",
    );
  }

  private renewAll(): void {
    for (const c of this.connections.values()) {
      if (c.ready && c.isOpen) this.deps.presence.renew(c.target);
    }
  }
}
