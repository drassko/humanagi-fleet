// TestLinkServer: a minimal RobotLink server for tests (F-06). It is a test
// double, not robot-link: identity enforcement and load belong to F-08.
// It implements what the robot side needs to be tested against: identity from
// the certificate, clock answers, commands only after the first clock answer,
// R10 (the newest stream wins) and the 5 s Hello timeout.
import { randomUUID } from "node:crypto";
import { X509Certificate } from "node:crypto";
import { Server, status, type ServerDuplexStream, type ServiceDefinition } from "@grpc/grpc-js";
import { Envelope, RobotLinkService, type Command } from "@humanagi/proto";
import { robotIdentity } from "../identity.js";
import { LINK_KEEPALIVE } from "@humanagi/robot-identity/tls";
import { linkServerCredentials, type TlsFiles } from "../tls.js";

export const HELLO_TIMEOUT_MS = 5_000;

/** A message the server received, or the end of a stream. */
export interface TranscriptEntry {
  robotId: string;
  /** Which stream of this robot, counted from 1. */
  stream: number;
  at: number;
  kind: "message" | "stream_end";
  envelope: Envelope | undefined;
}

export interface TestLinkServerOptions extends TlsFiles {
  keepaliveTimeMs?: number;
  keepaliveTimeoutMs?: number;
  helloTimeoutMs?: number;
}

/** What the server sends: an Envelope, or raw bytes (to send an unknown body). */
type Outgoing = Envelope | Buffer;

interface Stream {
  robotId: string;
  number: number;
  call: ServerDuplexStream<Envelope, Outgoing>;
  seq: bigint;
  clockAnswered: boolean;
  open: boolean;
  helloTimer: NodeJS.Timeout | undefined;
}

// The generated service, with a serializer that also passes raw bytes through.
const SERVICE: ServiceDefinition = {
  connect: {
    ...RobotLinkService.connect,
    responseSerialize: (value: Outgoing): Buffer =>
      Buffer.isBuffer(value) ? value : Buffer.from(Envelope.encode(value).finish()),
  },
};

export class TestLinkServer {
  readonly transcript: TranscriptEntry[] = [];
  /** How the server read the peer certificate: "getAuthContext" or "socket". */
  peerCertificateSource: "getAuthContext" | "socket" | undefined;
  private server: Server | undefined;
  private current = new Map<string, Stream>();
  private streamCounts = new Map<string, number>();
  private queued = new Map<string, (Partial<Envelope> | Buffer)[]>();
  private clockDelayMs = 0;
  private connectHandlers: ((robotId: string) => void)[] = [];
  private disconnectHandlers: ((robotId: string) => void)[] = [];
  private messageHandlers: ((entry: TranscriptEntry) => void)[] = [];

  constructor(private readonly opts: TestLinkServerOptions) {}

  async listen(port = 0): Promise<number> {
    const server = new Server({
      ...LINK_KEEPALIVE.server,
      "grpc.keepalive_time_ms":
        this.opts.keepaliveTimeMs ?? LINK_KEEPALIVE.server["grpc.keepalive_time_ms"],
      "grpc.keepalive_timeout_ms":
        this.opts.keepaliveTimeoutMs ?? LINK_KEEPALIVE.server["grpc.keepalive_timeout_ms"],
    });
    server.addService(SERVICE, {
      connect: (call: ServerDuplexStream<Envelope, Outgoing>) => this.onStream(call),
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.bindAsync(`127.0.0.1:${port}`, linkServerCredentials(this.opts), (err, bound) =>
        err ? reject(err) : resolve(bound),
      );
    });
  }

  async close(): Promise<void> {
    for (const s of this.current.values()) this.end(s);
    // A test double: no graceful shutdown, which can wait forever on a
    // session a stalled peer left behind.
    this.server?.forceShutdown();
    this.server = undefined;
    await Promise.resolve();
  }

  onConnect(handler: (robotId: string) => void): void {
    this.connectHandlers.push(handler);
  }

  onDisconnect(handler: (robotId: string) => void): void {
    this.disconnectHandlers.push(handler);
  }

  /** Called for every transcript entry as it is recorded. */
  onMessage(handler: (entry: TranscriptEntry) => void): void {
    this.messageHandlers.push(handler);
  }

  /** Delays every ClockSample by `ms`, as a stalled link would. */
  delayClockSamples(ms: number): void {
    this.clockDelayMs = ms;
  }

  /** Sends a command, or queues it until the robot's stream has had its first clock answer. */
  sendCommand(robotId: string, command: Command): void {
    this.sendOrQueue(robotId, { command });
  }

  /**
   * Sends a command at once, even before the stream's first clock answer, to
   * test the robot's CLOCK_UNKNOWN rule. robot-link never does this.
   */
  sendCommandNow(robotId: string, command: Command): void {
    const stream = this.current.get(robotId);
    if (stream) this.write(stream, { command });
  }

  /** Sends raw Envelope bytes (for example an unknown body), queued like a command. */
  sendRaw(robotId: string, bytes: Buffer): void {
    this.sendOrQueue(robotId, bytes);
  }

  isConnected(robotId: string): boolean {
    return this.current.has(robotId);
  }

  private sendOrQueue(robotId: string, body: Partial<Envelope> | Buffer): void {
    const stream = this.current.get(robotId);
    if (stream?.clockAnswered) {
      this.write(stream, body);
      return;
    }
    const queue = this.queued.get(robotId) ?? [];
    queue.push(body);
    this.queued.set(robotId, queue);
  }

  private write(stream: Stream, body: Partial<Envelope> | Buffer): void {
    if (!stream.open) return;
    if (Buffer.isBuffer(body)) {
      stream.call.write(body);
      return;
    }
    stream.seq += 1n;
    stream.call.write({
      messageId: randomUUID(),
      robotId: "",
      tenantId: "",
      schema: "",
      ...body,
      seq: stream.seq,
      sentAt: new Date(),
    });
  }

  private peerCertificate(
    call: ServerDuplexStream<Envelope, Outgoing>,
  ): X509Certificate | undefined {
    const raw = call.getAuthContext?.()?.sslPeerCertificate?.raw;
    if (raw) {
      this.peerCertificateSource = "getAuthContext";
      return new X509Certificate(raw);
    }
    return undefined;
  }

  private onStream(call: ServerDuplexStream<Envelope, Outgoing>): void {
    let robotId: string;
    try {
      const cert = this.peerCertificate(call);
      if (!cert) throw new Error("no peer certificate");
      robotId = robotIdentity(cert).robotId;
    } catch (error) {
      call.emit("error", { code: status.UNAUTHENTICATED, details: (error as Error).message });
      return;
    }
    // R10: the newest stream from a certificate wins.
    const previous = this.current.get(robotId);
    if (previous)
      this.end(previous, { code: status.ABORTED, details: "replaced by a newer stream" });

    const number = (this.streamCounts.get(robotId) ?? 0) + 1;
    this.streamCounts.set(robotId, number);
    const stream: Stream = {
      robotId,
      number,
      call,
      seq: 0n,
      clockAnswered: false,
      open: true,
      helloTimer: undefined,
    };
    this.current.set(robotId, stream);
    stream.helloTimer = setTimeout(
      () => this.end(stream, { code: status.DEADLINE_EXCEEDED, details: "no Hello within 5 s" }),
      this.opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
    );
    for (const h of this.connectHandlers) h(robotId);

    let sawHello = false;
    call.on("data", (envelope: Envelope) => {
      if (!stream.open) return;
      if (envelope.hello && !sawHello) {
        sawHello = true;
        clearTimeout(stream.helloTimer);
      }
      this.record(stream, "message", envelope);
      if (envelope.clockProbe) {
        const t0 = envelope.clockProbe.probeT0Ms;
        const answer = (): void => {
          this.write(stream, { clockSample: { echoT0Ms: t0, issuedAt: new Date() } });
          if (!stream.clockAnswered) {
            stream.clockAnswered = true;
            this.flush(stream);
          }
        };
        if (this.clockDelayMs > 0) setTimeout(answer, this.clockDelayMs);
        else answer();
      }
    });
    const ended = (): void => this.end(stream);
    call.on("end", ended);
    call.on("error", ended);
    call.on("cancelled", ended);
    call.on("close", ended);
  }

  private flush(stream: Stream): void {
    const queue = this.queued.get(stream.robotId) ?? [];
    this.queued.delete(stream.robotId);
    for (const item of queue) this.write(stream, item);
  }

  private end(stream: Stream, error?: { code: status; details: string }): void {
    if (!stream.open) return;
    stream.open = false;
    clearTimeout(stream.helloTimer);
    if (this.current.get(stream.robotId) === stream) this.current.delete(stream.robotId);
    this.record(stream, "stream_end", undefined);
    try {
      if (error) stream.call.emit("error", error);
      else stream.call.end();
    } catch {
      // The call may already be gone.
    }
    for (const h of this.disconnectHandlers) h(stream.robotId);
  }

  private record(
    stream: Stream,
    kind: TranscriptEntry["kind"],
    envelope: Envelope | undefined,
  ): void {
    const entry: TranscriptEntry = {
      robotId: stream.robotId,
      stream: stream.number,
      at: Date.now(),
      kind,
      envelope,
    };
    this.transcript.push(entry);
    for (const h of this.messageHandlers) h(entry);
  }
}
