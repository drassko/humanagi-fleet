/**
 * One robot's stream (F-08 §6). The robot opens it (rule 1) and sends Hello,
 * ClockProbe, StateSnapshot, MissionInventory, replayed events, then telemetry
 * (R2). robot-link answers every ClockProbe at once from the clock that stamps
 * Command.issued_at; the first answer makes the stream ready. Events are handed
 * to the event writer and stored (F-46); the mission inventory is only counted.
 */
import { randomUUID } from "node:crypto";
import { status, type ServerDuplexStream } from "@grpc/grpc-js";
import {
  AgentKind,
  Feature,
  type CommandAck,
  type DeliveryAck,
  type Envelope,
  type Event as RobotEvent,
  type MapRegistry,
  type Pose,
  type StateSnapshot,
} from "@humanagi/proto";
import type { SupportedCommand } from "@humanagi/db";
import type { Logger } from "@humanagi/shared";
import type { PeerIdentity } from "@humanagi/robot-identity/peer";
import {
  snapshotFields,
  supportedCommands,
  type PresenceSink,
  type PresenceTarget,
} from "./presence.js";
import type { EventSink } from "./events.js";
import type { Stats } from "./stats.js";

export const HELLO_TIMEOUT_MS = 5_000;
const SCHEMA = "humanagi.robot.v1";
const HEADER_FIELDS = new Set(["messageId", "robotId", "tenantId", "seq", "sentAt", "schema"]);

/** The body field of an Envelope, or "unknown" when none is set (an unknown body number, R11). */
export function bodyOf(envelope: Envelope): string {
  for (const [k, v] of Object.entries(envelope)) {
    if (!HEADER_FIELDS.has(k) && v !== undefined) return k;
  }
  return "unknown";
}

/** The snapshot fields a telemetry sample carries forward. */
export interface Carried {
  batteryPercent: number | null;
  activity: string | null;
  linkType: string | null;
  signalPercent: number | null;
}

export interface ConnectionDeps {
  presence: PresenceSink;
  /** Stores the stream's events (F-46). */
  events: EventSink;
  stats: Stats;
  log: Logger;
  helloTimeoutMs?: number;
  now?: () => Date;
  /** Called once when the stream ends, for whatever reason. */
  onEnd: (c: Connection, reason: string) => void;
  /** Called once when the stream becomes ready: queued commands may be sent (F-08 §7). */
  onReady?: (c: Connection) => void;
  /** Called with each CommandAck from the robot. */
  onAck?: (c: Connection, ack: CommandAck) => void;
  // F-18a (design §2, §5, §6).
  /** Called with each DeliveryAck from the robot. */
  onDeliveryAck?: (c: Connection, ack: DeliveryAck) => void;
  /** Called with each MapRegistry from the robot. */
  onRegistry?: (c: Connection, registry: MapRegistry) => void;
  /** Called with each StateSnapshot, after presence: dispatched runs follow it. */
  onSnapshot?: (c: Connection, state: StateSnapshot) => void;
  /** Called with each Event, after it is stored: MISSION_STARTED moves a dispatched run. */
  onEvent?: (c: Connection, event: RobotEvent) => void;
}

/** Hello's F-18a facts: lower-case feature names and the signing key IDs held; F-18b: the agent kind. */
export interface HelloFacts {
  features: string[];
  signingKeyIds: string[];
  agentKind?: "v1_agent" | "shim" | "simulator" | null;
}

/** Hello's agent kind as stored on presence (F-18b §6); null when unspecified or unknown. */
export const agentKindName = (k: AgentKind): "v1_agent" | "shim" | "simulator" | null =>
  k === AgentKind.AGENT_KIND_V1_AGENT
    ? "v1_agent"
    : k === AgentKind.AGENT_KIND_SHIM
      ? "shim"
      : k === AgentKind.AGENT_KIND_SIMULATOR
        ? "simulator"
        : null;

const featureName = (f: Feature): string | undefined => {
  const name = Feature[f];
  return typeof name === "string" &&
    name.startsWith("FEATURE_") &&
    f !== Feature.FEATURE_UNSPECIFIED
    ? name.slice("FEATURE_".length).toLowerCase()
    : undefined;
};

export class Connection {
  readonly id = randomUUID();
  readonly openedAt = Date.now();
  ready = false;
  /** The latest pose (from a Pose or a StateSnapshot), and when it arrived (ms since the epoch). */
  latestPose: Pose | undefined;
  latestPoseAt = 0;
  /** The last StateSnapshot's fields that telemetry carries forward (F-08 §9). */
  carried: Carried = { batteryPercent: null, activity: null, linkType: null, signalPercent: null };
  /** Commands sent on this stream; each is sent once per stream (F-08 §7). */
  readonly sentCommands = new Set<string>();
  /** Each sent command's correlation ID, for the logs and its audit rows. */
  readonly correlations = new Map<string, string>();
  /** F-18a: offers sent on this stream; each is sent once per stream. */
  readonly sentDeliveries = new Set<string>();
  /** F-18a: Hello's facts; `deliveries` when the robot takes DeliveryOffer. */
  facts: HelloFacts = { features: [], signingKeyIds: [] };
  private open = true;
  /** The reason given to close(); the call's own error event must not replace it. */
  private closing: string | undefined;
  private sawHello = false;
  /** Hello's supported verbs, kept for the first presence write (F-10 Technical Plan §2). */
  private supported: SupportedCommand[] | null = null;
  private seqOut = 0n;
  private lastSeqIn = 0n;
  private helloTimer: NodeJS.Timeout | undefined;
  private expiryTimer: NodeJS.Timeout | undefined;
  private readonly bodies = new Map<string, number>();
  private readonly loggedUnknown = new Set<string>();
  readonly log: Logger;

  constructor(
    readonly call: ServerDuplexStream<Envelope, Envelope>,
    readonly identity: PeerIdentity,
    private site: string,
    private readonly deps: ConnectionDeps,
  ) {
    this.log = deps.log.child({
      connection_id: this.id,
      tenant_id: identity.tenantId,
      robot_id: identity.robotId,
    });
  }

  /** The robot's site, as the certificate list last gave it (F-08 §5). */
  get siteId(): string {
    return this.site;
  }

  /** A reload found the robot at another site: its presence and events follow it. */
  moveTo(siteId: string): void {
    this.site = siteId;
  }

  get target(): PresenceTarget {
    return {
      connectionId: this.id,
      tenantId: this.identity.tenantId,
      robotId: this.identity.robotId,
      siteId: this.siteId,
    };
  }

  private posed(pose: Pose): void {
    this.latestPose = pose;
    this.latestPoseAt = (this.deps.now?.() ?? new Date()).getTime();
  }

  get isOpen(): boolean {
    return this.open;
  }

  /** The robot announced FEATURE_DELIVERY_V1 (Hello field 7). */
  get deliveries(): boolean {
    return this.facts.features.includes("delivery_v1");
  }

  start(): void {
    this.helloTimer = setTimeout(
      () => this.close("no_hello", status.DEADLINE_EXCEEDED, "no Hello within 5 s"),
      this.deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
    );
    // Rule 2 of Goal 2: a connection ends at its certificate's expiry.
    const untilExpiry = this.identity.notAfter.getTime() - Date.now();
    this.expiryTimer = setTimeout(
      () => this.close("certificate_expired", status.UNAUTHENTICATED, "certificate expired"),
      Math.max(0, Math.min(untilExpiry, 2_147_483_647)),
    );
    this.call.on("data", (envelope: Envelope) => this.onData(envelope));
    const ended = (): void => this.finish("closed");
    this.call.on("end", ended);
    this.call.on("error", ended);
    this.call.on("cancelled", ended);
    this.call.on("close", ended);
  }

  /** Sends one message; the Envelope header is filled here (R3: seq from 1 per connection). */
  send(body: Partial<Envelope>): void {
    if (!this.open) return;
    this.seqOut += 1n;
    this.call.write({
      messageId: randomUUID(),
      robotId: "",
      tenantId: "",
      schema: SCHEMA,
      ...body,
      seq: this.seqOut,
      sentAt: new Date(),
    });
  }

  /** Ends the stream with a gRPC status; `reason` is logged. */
  close(reason: string, code: status, details: string): void {
    if (!this.open) return;
    this.closing = reason;
    try {
      this.call.emit("error", { code, details });
    } catch {
      // The call may already be gone.
    }
    this.finish(reason);
  }

  private finish(reason: string): void {
    if (!this.open) return;
    this.open = false;
    const why = this.closing ?? reason;
    clearTimeout(this.helloTimer);
    clearTimeout(this.expiryTimer);
    try {
      this.call.end();
    } catch {
      // Already ended.
    }
    this.deps.onEnd(this, why);
  }

  /** Counts of each body received, for the close log line. */
  bodyCounts(): Record<string, number> {
    return Object.fromEntries(this.bodies);
  }

  private onData(envelope: Envelope): void {
    if (!this.open) return;
    // Every message names this robot and tenant, or leaves them empty after Hello.
    const robotOk = envelope.robotId === "" || envelope.robotId === this.identity.robotId;
    const tenantOk = envelope.tenantId === "" || envelope.tenantId === this.identity.tenantId;
    if (!robotOk || !tenantOk) {
      this.close("identity_mismatch", status.PERMISSION_DENIED, "message names another robot");
      return;
    }
    if (envelope.seq !== this.lastSeqIn + 1n) {
      this.deps.stats.inc("seq_gaps");
      this.log.warn(
        {
          event: "robot_link.seq_gap",
          expected: String(this.lastSeqIn + 1n),
          got: String(envelope.seq),
        },
        "sequence gap from robot",
      );
    }
    this.lastSeqIn = envelope.seq;
    const body = bodyOf(envelope);
    this.bodies.set(body, (this.bodies.get(body) ?? 0) + 1);

    if (envelope.hello) {
      if (!this.sawHello) {
        this.sawHello = true;
        clearTimeout(this.helloTimer);
        this.supported = supportedCommands(envelope.hello.supportedCommands);
        this.facts = {
          features: [
            ...new Set(
              envelope.hello.features.flatMap((f) => {
                const n = featureName(f);
                return n === undefined ? [] : [n];
              }),
            ),
          ].slice(0, 16),
          signingKeyIds: envelope.hello.signingKeyIds
            .filter((k) => /^[0-9a-f]{16}$/.test(k))
            .slice(0, 2),
          agentKind: agentKindName(envelope.hello.agentKind),
        };
        this.log.info(
          {
            event: "robot_link.hello",
            agent_kind: envelope.hello.agentKind,
            agent_version: envelope.hello.agentVersion,
          },
          "robot said hello",
        );
      }
      return;
    }
    if (envelope.clockProbe) {
      this.send({
        clockSample: { echoT0Ms: envelope.clockProbe.probeT0Ms, issuedAt: new Date() },
      });
      if (!this.ready) {
        this.ready = true;
        this.deps.presence.connected(this.target, this.supported, this.facts);
        this.deps.onReady?.(this);
      }
      return;
    }
    if (envelope.state) {
      this.deps.presence.snapshot(this.target, envelope.state);
      const f = snapshotFields(envelope.state);
      this.carried = {
        batteryPercent: f.batteryPercent ?? null,
        activity: f.activity ?? null,
        linkType: f.linkType ?? null,
        signalPercent: f.signalPercent ?? null,
      };
      if (envelope.state.pose) this.posed(envelope.state.pose);
      this.deps.onSnapshot?.(this, envelope.state);
      return;
    }
    if (envelope.pose) {
      this.posed(envelope.pose);
      return;
    }
    if (envelope.ack) {
      this.deps.onAck?.(this, envelope.ack);
      return;
    }
    if (envelope.event) {
      // Stored (F-46), with the time it was read; not published live (R9). No
      // Hello gate, as for snapshots: the target comes from the certificate.
      this.deps.events.received(
        this.target,
        envelope.event,
        this.deps.now?.() ?? new Date(),
        envelope.seq,
      );
      this.deps.onEvent?.(this, envelope.event);
      return;
    }
    if (envelope.deliveryAck) {
      this.deps.onDeliveryAck?.(this, envelope.deliveryAck);
      return;
    }
    if (envelope.mapRegistry) {
      this.deps.onRegistry?.(this, envelope.mapRegistry);
      return;
    }
    if (envelope.inventory) {
      // Counted only (F-08 Non-Goals; F-46 stores events, not the inventory).
      return;
    }
    // A body robot-link does not handle, or an unknown one: logged once per stream (R11).
    if (!this.loggedUnknown.has(body)) {
      this.loggedUnknown.add(body);
      this.deps.stats.inc("unknown_bodies");
      this.log.info({ event: "robot_link.unknown_body", body }, "body ignored");
    }
  }
}
