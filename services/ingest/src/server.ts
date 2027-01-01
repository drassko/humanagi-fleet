/**
 * ingest's robot-facing gRPC server (F-12 §4, §7): mutual TLS 1.3 against the
 * robot CA, the identity from the client certificate, and the certificate
 * cache's check at stream open and after every load. ingest fails closed
 * (ADR-0045 note): with the cache empty, failed or stale, new streams are
 * refused and open ones closed with UNAVAILABLE; a certificate that is no
 * longer current closes its streams with UNAUTHENTICATED, as robot-link does;
 * each stream also closes at its certificate's notAfter.
 */
import { randomUUID } from "node:crypto";
import {
  Server,
  ServerCredentials,
  status,
  type ServerDuplexStream,
  type ServerWritableStream,
} from "@grpc/grpc-js";
import {
  IngestService,
  type Chunk,
  type ChunkAck,
  type FetchChunk,
  type FetchRequest,
} from "@humanagi/proto";
import { serveFetch } from "./fetch.js";
import type { CacheListener, CertificateCache, Refusal } from "@humanagi/robot-identity/cache";
import { BadIdentity, peerIdentity, type PeerIdentity } from "@humanagi/robot-identity/peer";
import { LINK_KEEPALIVE } from "@humanagi/robot-identity/tls";
import type { Logger } from "@humanagi/shared";
import { UploadStream, type StreamDeps, type StreamEnd } from "./upload.js";

const CORRELATION = /^[A-Za-z0-9-]{1,64}$/;

export interface IngestServerDeps extends Omit<StreamDeps, "log"> {
  credentials: ServerCredentials;
  cache: CertificateCache;
  log: Logger;
  /** Server options over the shared keepalive values (tests shorten them). */
  serverOptions?: Record<string, number>;
}

interface Open {
  identity: PeerIdentity;
  call: ServerDuplexStream<Chunk, ChunkAck>;
  log: Logger;
  open: boolean;
  timer: NodeJS.Timeout | undefined;
  close(reason: string, how: StreamEnd): void;
}

/** A refusal from the cache: an outage is UNAVAILABLE, a certificate UNAUTHENTICATED. */
function codeFor(refusal: Refusal): status {
  return refusal === "not_current" ? status.UNAUTHENTICATED : status.UNAVAILABLE;
}

export class IngestServer implements CacheListener {
  private server: Server | undefined;
  private readonly streams = new Set<Open>();
  private accepting = true;

  constructor(private readonly deps: IngestServerDeps) {
    deps.cache.setListener(this);
  }

  async listen(port: number, host = "0.0.0.0"): Promise<number> {
    const server = new Server({ ...LINK_KEEPALIVE.server, ...this.deps.serverOptions });
    server.addService(IngestService, {
      upload: (call: ServerDuplexStream<Chunk, ChunkAck>) => this.onStream(call),
      // F-18a: a robot pulls an offered file.
      fetch: (call: ServerWritableStream<FetchRequest, FetchChunk>) => void this.onFetch(call),
    });
    this.server = server;
    return new Promise<number>((resolve, reject) =>
      server.bindAsync(`${host}:${port}`, this.deps.credentials, (err, p) =>
        err ? reject(err) : resolve(p),
      ),
    );
  }

  streamCount(): number {
    return this.streams.size;
  }

  /** Graceful stop: no new streams, then every stream closed with UNAVAILABLE. */
  async close(): Promise<void> {
    this.accepting = false;
    for (const s of [...this.streams]) {
      s.close("shutdown", {
        kind: "error",
        code: status.UNAVAILABLE,
        details: "ingest is stopping",
      });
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

  // CacheListener ----------------------------------------------------------------

  revalidate(): void {
    for (const s of [...this.streams]) {
      const refusal = this.deps.cache.check(
        s.identity.tenantId,
        s.identity.robotId,
        s.identity.fingerprint,
      );
      if (refusal) {
        s.close(refusal === "not_current" ? "certificate" : "outage", {
          kind: "error",
          code: codeFor(refusal),
          details:
            refusal === "not_current" ? "certificate no longer accepted" : "ingest unavailable",
        });
      }
    }
  }

  connectedFingerprints(): Iterable<string> {
    return [...this.streams].map((s) => s.identity.fingerprint);
  }

  // Fetch (F-18a) ------------------------------------------------------------------

  private async onFetch(call: ServerWritableStream<FetchRequest, FetchChunk>): Promise<void> {
    const fail = (code: status, details: string): void => {
      try {
        call.emit("error", { code, details });
      } catch {
        // The call may already be gone.
      }
    };
    if (!this.accepting) {
      fail(status.UNAVAILABLE, "ingest is stopping");
      return;
    }
    let identity: PeerIdentity;
    try {
      identity = peerIdentity(call.getAuthContext?.()?.sslPeerCertificate?.raw);
    } catch {
      fail(status.UNAUTHENTICATED, "robot not accepted");
      return;
    }
    const refusal = this.deps.cache.check(
      identity.tenantId,
      identity.robotId,
      identity.fingerprint,
    );
    const entry = this.deps.cache.entry(identity.tenantId, identity.robotId);
    if (refusal || !entry) {
      fail(codeFor(refusal ?? "not_current"), "robot not accepted");
      return;
    }
    const header = call.metadata.get("x-correlation-id")[0];
    const correlationId =
      typeof header === "string" && CORRELATION.test(header) ? header : randomUUID();
    let open = true;
    call.on("cancelled", () => {
      open = false;
    });
    await serveFetch(
      {
        db: this.deps.db,
        stats: this.deps.stats,
        log: this.deps.log.child({
          tenant_id: identity.tenantId,
          robot_id: identity.robotId,
          correlation_id: correlationId,
        }),
      },
      {
        tenantId: identity.tenantId,
        robotId: identity.robotId,
        siteId: entry.siteId,
        correlationId,
      },
      call.request,
      {
        write: (chunk) => {
          call.write(chunk);
        },
        end: () => call.end(),
        fail,
        isOpen: () => open,
      },
    );
  }

  // Streams ------------------------------------------------------------------------

  private refuse(
    call: ServerDuplexStream<Chunk, ChunkAck>,
    code: status,
    reason: string,
    extra: Record<string, unknown>,
  ): void {
    this.deps.stats.inc(`streams_refused.${reason}`);
    this.deps.log.warn({ event: "ingest.stream.refused", reason, ...extra }, "stream refused");
    call.emit("error", {
      code,
      details: code === status.UNAVAILABLE ? "ingest unavailable" : "robot not accepted",
    });
  }

  private onStream(call: ServerDuplexStream<Chunk, ChunkAck>): void {
    const peer = call.getPeer();
    if (!this.accepting) {
      call.emit("error", { code: status.UNAVAILABLE, details: "ingest is stopping" });
      return;
    }
    let identity: PeerIdentity;
    try {
      identity = peerIdentity(call.getAuthContext?.()?.sslPeerCertificate?.raw);
    } catch (err) {
      const message = err instanceof BadIdentity ? err.message : "identity check failed";
      this.refuse(call, status.UNAUTHENTICATED, "bad_identity", { detail: message, peer });
      return;
    }
    const refusal = this.deps.cache.check(
      identity.tenantId,
      identity.robotId,
      identity.fingerprint,
    );
    const entry = this.deps.cache.entry(identity.tenantId, identity.robotId);
    if (refusal || !entry) {
      this.refuse(call, codeFor(refusal ?? "not_current"), refusal ?? "not_current", {
        tenant_id: identity.tenantId,
        robot_id: identity.robotId,
        fingerprint_prefix: identity.fingerprint.slice(0, 12),
        peer,
      });
      return;
    }
    this.deps.cache.noteConnected(identity.fingerprint);

    const header = call.metadata.get("x-correlation-id")[0];
    const correlationId =
      typeof header === "string" && CORRELATION.test(header) ? header : randomUUID();
    const streamId = randomUUID();
    const log = this.deps.log.child({
      tenant_id: identity.tenantId,
      robot_id: identity.robotId,
      correlation_id: correlationId,
      stream_id: streamId,
    });
    const s: Open = {
      identity,
      call,
      log,
      open: true,
      timer: undefined,
      close: (reason, how) => {
        if (!s.open) return;
        s.open = false;
        clearTimeout(s.timer);
        this.streams.delete(s);
        this.deps.stats.inc(`streams_closed.${reason}`);
        log.info({ event: "ingest.stream.closed", reason }, "upload stream closed");
        try {
          if (how.kind === "done") call.end();
          else if (how.kind === "superseded") {
            call.emit("error", { code: status.ABORTED, details: "superseded" });
          } else call.emit("error", { code: how.code, details: how.details });
        } catch {
          // The call may already be gone.
        }
      },
    };
    this.streams.add(s);
    // The stream ends with its certificate (§7).
    const left = identity.notAfter.getTime() - Date.now();
    s.timer = setTimeout(
      () =>
        s.close("certificate", {
          kind: "error",
          code: status.UNAUTHENTICATED,
          details: "certificate expired",
        }),
      Math.max(0, Math.min(left, 2 ** 31 - 1)),
    );
    s.timer.unref();

    const handler = new UploadStream(
      streamId,
      {
        tenantId: identity.tenantId,
        robotId: identity.robotId,
        siteId: entry.siteId,
        correlationId,
      },
      { ...this.deps, log },
      {
        send: (ack) => {
          if (s.open) call.write(ack);
        },
        end: (how) =>
          s.close(
            how.kind === "superseded" ? "superseded" : how.kind === "done" ? "done" : "error",
            how,
          ),
        isOpen: () => s.open,
      },
    );
    call.on("data", (chunk: Chunk) => handler.onChunk(chunk));
    const gone = (reason: string) => () => {
      // The robot ended or cancelled its side: stop all work on this stream.
      if (!s.open) return;
      s.open = false;
      clearTimeout(s.timer);
      this.streams.delete(s);
      this.deps.stats.inc(`streams_closed.${reason}`);
      log.info({ event: "ingest.stream.closed", reason }, "upload stream closed");
    };
    call.on("cancelled", gone("cancelled"));
    call.on("error", gone("error"));
    call.on("end", () => {
      // The robot finished sending: answer what is queued, then end.
      void handler.drain().then(() => s.close("done", { kind: "done" }));
    });
  }
}
