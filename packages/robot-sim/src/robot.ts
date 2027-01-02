// The simulated robot (F-06): a v1 robot that follows rules R1–R11 of
// packages/proto/README.md against a RobotLink server, over mutual TLS.
import { LINK_KEEPALIVE } from "@humanagi/robot-identity/tls";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { ClientDuplexStream } from "@grpc/grpc-js";
import {
  Activity,
  AckState,
  AgentKind,
  CommandEffect,
  CommandVerb,
  ErrorReason,
  EventType,
  Feature,
  LinkType,
  MissionResult,
  RejectReason,
  RobotLinkClient,
  type Command,
  type CommandAck,
  type DeliveryOffer,
  type Envelope,
  type StateSnapshot,
} from "@humanagi/proto";
import { DeliveryHandler, type SimDelivery } from "./delivery.js";
import { ClockEstimator } from "./clock.js";
import { CommandMemory } from "./dedup.js";
import { EventBuffer } from "./events.js";
import { GraphWalker, type WalkGraph } from "./graph-walk.js";
import { capturesWith, type LegacyEntry } from "./legacy-sensors.js";
import {
  allowedVerbs,
  applyCommand,
  endRun,
  INVENTORY_LIMIT,
  initialState,
  isRunning,
  listedMissions,
  startRun,
  stepRun,
  verbOf,
  type MissionFile,
  type NavEvent,
  type NavState,
  type RobotRole,
} from "./nav.js";
import { BlackholeProxy } from "./proxy.js";
import { robotCredentials } from "./tls.js";

export const SCHEMA = "humanagi.robot.v1";
const STATE_INTERVAL_MS = 5_000;
const MAX_BACKOFF_MS = 5_000;

/** The effects this robot declares in Hello (F-06 Technical Plan §3). */
export const SIM_CAPABILITIES = [
  { verb: CommandVerb.COMMAND_VERB_DISPATCH, effect: CommandEffect.COMMAND_EFFECT_STARTS_RUN },
  { verb: CommandVerb.COMMAND_VERB_PAUSE, effect: CommandEffect.COMMAND_EFFECT_PAUSES_RUN },
  { verb: CommandVerb.COMMAND_VERB_RESUME, effect: CommandEffect.COMMAND_EFFECT_RESUMES_RUN },
  { verb: CommandVerb.COMMAND_VERB_SKIP_POI, effect: CommandEffect.COMMAND_EFFECT_SKIPS_POI },
  {
    verb: CommandVerb.COMMAND_VERB_END_MISSION,
    effect: CommandEffect.COMMAND_EFFECT_RETURNS_TO_MISSION_HOME,
  },
  {
    verb: CommandVerb.COMMAND_VERB_STOP_REQUEST,
    effect: CommandEffect.COMMAND_EFFECT_HALTS_AND_LATCHES_ERROR,
  },
  { verb: CommandVerb.COMMAND_VERB_RESET, effect: CommandEffect.COMMAND_EFFECT_CLEARS_ERROR },
];
const SUPPORTED = new Set(SIM_CAPABILITIES.map((c) => c.verb));

export interface MissionSource {
  name: string;
  content: string;
}

export interface RobotSetup {
  inventory?: MissionSource[];
  activity?: Activity;
  errorId?: string;
}

export interface SimRobotOptions {
  /** host:port of the RobotLink server. */
  target: string;
  cert: string;
  key: string;
  ca: string;
  robotId: string;
  tenantId: string;
  /** A guide robot runs its missions in GUIDING (F-10); default inspection. */
  role?: RobotRole;
  /** Called when a run ends on its own (not by a command), with its result. */
  onRunEnded?: (result: MissionResult) => void;
  /**
   * F-18b: called with each capture a stop `measure` step makes, tagged
   * `node:<graph id>:<n>` (or `node:<n>` when the delivered graph file names no
   * graph), for the run it belongs to. MissionUploads turns these into uploads.
   */
  onCaptures?: (runId: string, captures: { poiRef: string }[]) => void;
  /** F-18b: called when a run ends, however it ended, with its run ID. */
  onRunClosed?: (runId: string, result: MissionResult) => void;
  /** F-18b: report `completed_steps` / `total_steps` as today's agent does (default off). */
  reportSteps?: boolean;
  inventory?: MissionSource[];
  setup?: { activity?: Activity; errorId?: string };
  pose?: "known" | "unknown";
  positionHz?: number;
  /**
   * F-14a: a real pose graph to walk while navigating, with the map version to
   * report (given together; the CLI refuses one without the other). Without
   * them the robot moves along x and reports version 0 and graph "sim-graph".
   */
  graph?: WalkGraph;
  mapVersion?: number;
  /** F-14a: the walk's speed (default 0.8 m/s, synthetic) and seed (default 1). */
  walk?: { speedMps?: number; seed?: number };
  waypointMs?: number;
  captureMs?: number;
  endMissionDelayMs?: number;
  reconnectMinMs?: number;
  /** The robot's monotonic clock in milliseconds. */
  clock?: () => number;
  /** Route traffic through a local proxy, so blackhole() can stall it. */
  viaProxy?: boolean;
  /** TLS server name to check; defaults to the target's host. */
  serverName?: string;
  log?: (message: string) => void;
  /**
   * F-18a: take deliveries as a robot behind the shim does: the signing keys it
   * holds, its map registry, and the ingest it fetches from.
   */
  delivery?: SimDelivery;
}

type LegacyStep = {
  action?: string;
  target_node_id?: number;
  init_node_id?: number;
  graph_file?: string;
  sensors?: LegacyEntry[];
};

/**
 * F-18b §8: where a legacy mission captures. A stop `measure` step (one with a
 * capturing entry, not only moves or session entries) makes one capture at the
 * node of the navigate before it, or at the relocate node before any navigate.
 * Undefined when the mission has no `measure` step.
 */
function legacyCaptures(steps: readonly LegacyStep[]): Partial<MissionFile> {
  if (!steps.some((s) => s.action === "measure")) return {};
  const captures: number[] = [];
  const navigateAt: number[] = [];
  let startCaptures = 0;
  let startNode = 0;
  let graphFile: string | undefined;
  steps.forEach((step, i) => {
    if (step.action === "relocate") {
      startNode = typeof step.init_node_id === "number" ? step.init_node_id : 0;
      if (typeof step.graph_file === "string") graphFile = step.graph_file.split("/").pop();
    } else if (step.action === "navigate" && typeof step.target_node_id === "number") {
      captures.push(0);
      navigateAt.push(i);
    } else if (step.action === "measure" && (step.sensors ?? []).some(capturesWith)) {
      if (captures.length === 0) startCaptures += 1;
      else captures[captures.length - 1] = (captures[captures.length - 1] ?? 0) + 1;
    }
  });
  return {
    captures,
    startCaptures,
    startNode,
    ...(graphFile === undefined ? {} : { graphFile }),
    steps: { total: steps.length, navigateAt },
  };
}

/** A mission file as the robot holds it: name, content, SHA-256 and its navigate nodes. */
export function missionFile(source: MissionSource): MissionFile {
  const sha256 = createHash("sha256").update(source.content).digest();
  let nodes: number[];
  let legacy: Partial<MissionFile> = {};
  try {
    const parsed = JSON.parse(source.content) as {
      steps?: { action?: string; node?: number }[];
      mission_steps?: LegacyStep[];
    };
    nodes = (parsed.steps ?? [])
      .filter((s) => s.action === "navigate" && typeof s.node === "number")
      .map((s) => s.node as number);
    // F-18a: today's legacy mission format, as compiled for the shim.
    if (nodes.length === 0) {
      nodes = (parsed.mission_steps ?? [])
        .filter((s) => s.action === "navigate" && typeof s.target_node_id === "number")
        .map((s) => s.target_node_id as number);
      if (nodes.length > 0) legacy = legacyCaptures(parsed.mission_steps ?? []);
    }
  } catch {
    nodes = [];
  }
  return {
    name: source.name,
    content: source.content,
    sha256: new Uint8Array(sha256),
    sha256Hex: sha256.toString("hex"),
    nodes: nodes.length ? nodes : [1, 2, 3],
    ...legacy,
  };
}

interface Connection {
  id: number;
  call: ClientDuplexStream<Envelope, Envelope>;
  seq: bigint;
  timers: NodeJS.Timeout[];
  live: boolean;
  gotMessage: boolean;
}

interface Pending {
  commandId: string;
  ttlMs: number;
  runId: string;
}

export class SimRobot {
  readonly transcript: Envelope[] = [];
  private readonly now: () => number;
  private readonly clock: ClockEstimator;
  private readonly memory: CommandMemory;
  private readonly events: EventBuffer;
  private readonly inventory = new Map<string, MissionFile>();
  private nav: NavState;
  private boot = 1;
  private client: RobotLinkClient | undefined;
  private proxy: BlackholeProxy | undefined;
  private conn: Connection | undefined;
  private connCounter = 0;
  private runTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  /** offlineFor(): no reconnect before this time (Date.now() milliseconds). */
  private offlineUntil = 0;
  private backoffMs: number;
  private stopped = true;
  private withholdNextHello = false;
  private dispatchPending: Pending | undefined;
  private endPending: Pending[] = [];
  private x = 0;
  /** F-14a: the graph walk, the walking time so far, and when the pose was last taken. */
  private readonly walker: GraphWalker | undefined;
  private walkedMs = 0;
  private walkClockAt: number | undefined;
  private proxyTarget = "";
  // What the snapshot reports beyond the nav state (F-10: set by the setters).
  private batteryPercent = 80;
  /** undefined: charging while the activity is CHARGING. */
  private charging: boolean | undefined;
  private link: { type: LinkType; signalPercent: number } = {
    type: LinkType.LINK_TYPE_WIFI,
    signalPercent: 80,
  };
  private maintenanceReason = "Scheduled maintenance";
  /** The activity to return to when maintenance ends. */
  private beforeMaintenance: Activity = Activity.ACTIVITY_IDLE;
  private errorMessage = "Latched error";
  private readonly log: (message: string) => void;
  /** F-18a: the delivery side, when the robot takes deliveries. */
  readonly deliveries: DeliveryHandler | undefined;

  constructor(private readonly opts: SimRobotOptions) {
    this.now = opts.clock ?? (() => performance.now());
    this.clock = new ClockEstimator(this.now);
    this.memory = new CommandMemory(this.now);
    this.events = new EventBuffer(this.now);
    this.backoffMs = opts.reconnectMinMs ?? 500;
    this.log = opts.log ?? ((message) => console.warn(`robot-sim ${opts.robotId}: ${message}`));
    this.nav = initialState(opts.role ?? "inspection");
    this.walker =
      opts.graph === undefined
        ? undefined
        : new GraphWalker(opts.graph, opts.walk?.speedMps ?? 0.8, opts.walk?.seed ?? 1);
    for (const source of opts.inventory ?? []) this.inventory.set(source.name, missionFile(source));
    this.deliveries =
      opts.delivery === undefined ? undefined : new DeliveryHandler(opts.robotId, opts.delivery);
    if (opts.setup?.activity !== undefined) {
      this.nav = { ...this.nav, activity: opts.setup.activity, resumeTo: opts.setup.activity };
    }
    if (opts.setup?.errorId) {
      this.nav = {
        ...this.nav,
        activity: Activity.ACTIVITY_ERROR,
        errorId: opts.setup.errorId,
        errorReason: ErrorReason.ERROR_REASON_OTHER,
      };
    }
  }

  get state(): NavState {
    return this.nav;
  }

  /** What the snapshot reports beyond the nav state, and whether a stream is live (F-43). */
  get report(): {
    battery: number;
    charging: boolean;
    link: { type: LinkType; signalPercent: number };
    online: boolean;
  } {
    return {
      battery: this.batteryPercent,
      charging: this.isCharging(),
      link: { ...this.link },
      online: this.conn?.live === true,
    };
  }

  /** Connects and keeps connecting until stop(). */
  async start(): Promise<void> {
    this.stopped = false;
    await this.newClient();
    this.connect();
  }

  /** A clean close of the current stream; the robot reconnects after reconnectMinMs. */
  close(): Promise<void> {
    const conn = this.conn;
    if (!conn) return Promise.resolve();
    this.dropConnection(conn, false);
    conn.call.end();
    this.scheduleReconnect();
    return Promise.resolve();
  }

  /**
   * Takes the robot off the link for `ms` (F-43, a dev-fleet and test aid, not
   * robot behaviour): the stream is cancelled, so the server sees it end at
   * once, and no reconnect happens before the hold ends. The run keeps going
   * and its events are buffered, as on a real link loss; recently sent events
   * are replayed after the reconnect. Called again during the hold, it extends
   * the hold.
   */
  offlineFor(ms: number): void {
    if (this.stopped) throw new Error("the robot is not started");
    this.offlineUntil = Math.max(this.offlineUntil, Date.now() + ms);
    this.backoffMs = this.opts.reconnectMinMs ?? 500;
    const conn = this.conn;
    if (conn) {
      this.dropConnection(conn, true);
      conn.call.cancel();
    }
    this.scheduleReconnect();
  }

  /** Stalls the link for `ms` in both directions (needs viaProxy). */
  blackhole(ms: number): Promise<void> {
    if (!this.proxy) throw new Error("blackhole needs viaProxy: true");
    this.proxy.blackhole(ms);
    return Promise.resolve();
  }

  /** A new process: nav state, remembered IDs and buffered events survive; seq and the clock reset. */
  async restart(): Promise<void> {
    const conn = this.conn;
    if (conn) this.dropConnection(conn, true);
    this.clearRunTimer();
    this.client?.close();
    this.boot += 1;
    this.memory.rebooted();
    if (this.stopped) return;
    await this.newClient();
    this.scheduleReconnect();
  }

  /** Shuts the robot down for good. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.offlineUntil = 0;
    this.clearRunTimer();
    const conn = this.conn;
    if (conn) {
      this.dropConnection(conn, false);
      conn.call.end();
    }
    this.client?.close();
    await this.proxy?.close();
    this.proxy = undefined;
  }

  /** Changes a mission file on the robot; the inventory is sent again. */
  editMission(name: string, content: string): void {
    this.inventory.set(name, missionFile({ name, content }));
    this.sendInventory();
  }

  /** A run started on the robot (R8): the robot creates the run_id. */
  startManualRun(name: string): void {
    const file = this.inventory.get(name);
    if (!file || this.nav.activity !== Activity.ACTIVITY_IDLE)
      throw new Error(`cannot start a manual run of ${name}`);
    this.nav = startRun(this.nav, file, randomUUID(), true);
    this.emit([{ type: EventType.EVENT_TYPE_MISSION_STARTED }]);
    this.afterChange();
  }

  // --- setters (F-10 Technical Plan §11): the dev fleet's starting states ---

  /** The battery's charge in per cent, and whether it charges (default: while CHARGING). */
  setBattery(percent: number, charging?: boolean): void {
    this.batteryPercent = Math.max(0, Math.min(100, Math.round(percent)));
    this.charging = charging;
    this.afterChange();
  }

  /** The link the robot reports. */
  setLink(type: LinkType, signalPercent: number): void {
    this.link = { type, signalPercent: Math.max(0, Math.min(100, Math.round(signalPercent))) };
    this.afterChange();
  }

  /** Maintenance with a reason (activity MAINTENANCE); null ends it and restores the activity. */
  setMaintenance(reason: string | null): void {
    if (reason === null) {
      if (this.nav.activity !== Activity.ACTIVITY_MAINTENANCE) return;
      const back = this.beforeMaintenance;
      this.nav = { ...this.nav, activity: back, resumeTo: back };
    } else {
      if (this.nav.activity !== Activity.ACTIVITY_MAINTENANCE) {
        this.beforeMaintenance = this.nav.activity;
      }
      this.maintenanceReason = reason;
      this.nav = {
        ...this.nav,
        activity: Activity.ACTIVITY_MAINTENANCE,
        resumeTo: Activity.ACTIVITY_MAINTENANCE,
      };
    }
    this.afterChange();
  }

  /**
   * Latches a new error (a new error_id), activity ERROR, as the robot's own
   * fault would. A run in progress is ended first (abortRun), never left
   * half-open (F-43). Emits ERROR_RAISED, as a stop request does.
   */
  latchError(reason: ErrorReason, message: string): void {
    if (this.hasRun()) this.abortRun(message);
    this.errorMessage = message;
    this.nav = {
      ...this.nav,
      activity: Activity.ACTIVITY_ERROR,
      resumeTo: Activity.ACTIVITY_IDLE,
      ending: false,
      errorId: randomUUID(),
      errorReason: reason,
    };
    this.emit([
      { type: EventType.EVENT_TYPE_ERROR_RAISED, ...(message ? { reason: message } : {}) },
    ]);
    this.afterChange();
  }

  /** Clears the latched error without a command; activity IDLE. Emits ERROR_CLEARED, as a reset does. */
  clearError(): void {
    const latched = this.nav.errorId !== "";
    this.nav = {
      ...this.nav,
      activity: Activity.ACTIVITY_IDLE,
      resumeTo: Activity.ACTIVITY_IDLE,
      errorId: "",
      errorReason: ErrorReason.ERROR_REASON_UNSPECIFIED,
    };
    if (latched) this.emit([{ type: EventType.EVENT_TYPE_ERROR_CLEARED }]);
    this.afterChange();
  }

  /**
   * Ends the current run on the robot (F-43): IDLE with the result,
   * MISSION_FINISHED (with `reason`), a dispatched run's COMPLETED answer,
   * then onRunEnded, all with the result CANCELLED. The run ID is kept, as at
   * any run's end.
   */
  abortRun(reason = ""): void {
    const result = MissionResult.MISSION_RESULT_CANCELLED;
    if (!this.hasRun()) throw new Error("abortRun needs a run");
    const runId = this.nav.runId;
    const ended = endRun(this.nav, result, reason);
    this.nav = ended.state;
    this.emit(ended.events, runId);
    this.runEnded(result, runId);
    this.afterChange();
    this.opts.onRunEnded?.(result);
  }

  /** Changes only the reported activity, for statuses without a run (idle, charging, navigating). */
  setActivity(activity: Activity): void {
    if (this.hasRun()) throw new Error("setActivity is for a robot without a run");
    // No run: the run ID is cleared, so the run timer never steps this activity.
    this.nav = { ...this.nav, activity, resumeTo: activity, runId: "", mission: undefined };
    this.afterChange();
  }

  /** Pauses the current run on the robot: activity PAUSED, the run kept. */
  pauseRun(): void {
    const nav = this.nav;
    if (!this.hasRun() || nav.activity === Activity.ACTIVITY_PAUSED || nav.ending) {
      throw new Error("pauseRun needs a running, unpaused run");
    }
    this.nav = { ...nav, activity: Activity.ACTIVITY_PAUSED, resumeTo: nav.activity };
    this.afterChange();
  }

  /** Resumes a run paused on the robot (F-43): back to the activity it paused in. */
  resumeRun(): void {
    const nav = this.nav;
    if (!this.hasRun() || nav.activity !== Activity.ACTIVITY_PAUSED) {
      throw new Error("resumeRun needs a paused run");
    }
    this.nav = { ...nav, activity: nav.resumeTo };
    this.afterChange();
  }

  /** Opens a second stream with the same certificate (R10); it becomes the current one. */
  openSecondStream(): Promise<void> {
    const old = this.conn;
    if (old) this.dropConnection(old, false);
    this.connect();
    return Promise.resolve();
  }

  /** Reconnects with a stream that never sends Hello; the server must close it within 5 s. */
  async withholdHello(): Promise<void> {
    this.withholdNextHello = true;
    await this.close();
  }

  // --- connection -------------------------------------------------------

  private async newClient(): Promise<void> {
    const [host = "localhost", port = "0"] = this.opts.target.split(":");
    let target = this.opts.target;
    if (this.opts.viaProxy) {
      if (!this.proxy) {
        this.proxy = new BlackholeProxy(host, Number(port));
        const local = await this.proxy.listen();
        target = `127.0.0.1:${local}`;
        this.proxyTarget = target;
      } else {
        target = this.proxyTarget;
      }
    }
    const serverName = this.opts.serverName ?? host;
    this.client = new RobotLinkClient(target, robotCredentials(this.opts), {
      "grpc.ssl_target_name_override": serverName,
      "grpc.default_authority": serverName,
      ...LINK_KEEPALIVE.client,
      "grpc.initial_reconnect_backoff_ms": this.opts.reconnectMinMs ?? 500,
      "grpc.max_reconnect_backoff_ms": MAX_BACKOFF_MS,
    });
  }

  private connect(): void {
    if (this.stopped || !this.client) return;
    const call = this.client.connect();
    const conn: Connection = {
      id: ++this.connCounter,
      call,
      seq: 0n,
      timers: [],
      live: true,
      gotMessage: false,
    };
    this.conn = conn;
    this.clock.reset();
    call.on("data", (envelope: Envelope) => this.receive(conn, envelope));
    call.on("error", () => this.lost(conn));
    call.on("end", () => this.lost(conn));
    call.on("close", () => this.lost(conn));
    if (this.withholdNextHello) {
      this.withholdNextHello = false;
      return;
    }
    // R2: Hello, ClockProbe, StateSnapshot, MissionInventory, buffered events, telemetry.
    this.send(conn, {
      robotId: this.opts.robotId,
      tenantId: this.opts.tenantId,
      schema: SCHEMA,
      hello: {
        agentVersion: "robot-sim 0.0.0",
        agentKind: AgentKind.AGENT_KIND_SIMULATOR,
        navBuild: "sim-nav 0.0.0",
        robotModelCode: "A2",
        supportedCommands: SIM_CAPABILITIES,
        // F-18a: the delivery feature and the keys held, when it takes deliveries.
        features: this.deliveries ? [Feature.FEATURE_DELIVERY_V1] : [],
        signingKeyIds: this.deliveries?.keyIds ?? [],
      },
    });
    this.probe(conn);
    this.send(conn, { state: this.snapshot() });
    this.sendInventory();
    // F-18a (R2): the map registry follows the inventory.
    if (this.deliveries) {
      this.send(conn, { mapRegistry: { entries: this.deliveries.registry, truncated: false } });
    }
    for (const buffered of this.events.pending()) {
      this.send(conn, { event: this.events.toWire(buffered, this.boot) });
      this.events.markSent(buffered);
    }
    const hz = this.opts.positionHz ?? 2;
    if (hz > 0) conn.timers.push(setInterval(() => this.sendPose(conn), 1000 / hz));
    conn.timers.push(
      setInterval(() => this.send(conn, { state: this.snapshot() }), STATE_INTERVAL_MS),
    );
    this.scheduleRun();
  }

  private lost(conn: Connection): void {
    if (!conn.live) return;
    this.dropConnection(conn, true);
    this.scheduleReconnect();
  }

  private dropConnection(conn: Connection, unclean: boolean): void {
    if (!conn.live) return;
    conn.live = false;
    for (const t of conn.timers) clearTimeout(t);
    if (unclean) this.events.connectionLost();
    if (this.conn === conn) this.conn = undefined;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.max(this.backoffMs, this.offlineUntil - Date.now());
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.reconnectTimer = setTimeout(() => this.reconnectDue(), delay);
  }

  /** The reconnect timer: waits out an offlineFor() hold (re-armed in reconnectTimer), then connects. */
  private reconnectDue(): void {
    this.reconnectTimer = undefined;
    if (this.stopped) return;
    const hold = this.offlineUntil - Date.now();
    if (hold > 0) {
      this.reconnectTimer = setTimeout(() => this.reconnectDue(), hold);
      return;
    }
    if (!this.conn) this.connect();
  }

  private send(conn: Connection, body: Partial<Envelope>): void {
    if (!conn.live) return;
    conn.seq += 1n;
    const envelope: Envelope = {
      // Identity may be empty after Hello on gRPC (the certificate's identity).
      messageId: body.pose ? "" : randomUUID(),
      robotId: "",
      tenantId: "",
      seq: conn.seq,
      sentAt: new Date(),
      schema: "",
      ...body,
    };
    this.transcript.push(envelope);
    conn.call.write(envelope);
  }

  private sendCurrent(body: Partial<Envelope>): boolean {
    const conn = this.conn;
    if (!conn?.live) return false;
    this.send(conn, body);
    return true;
  }

  private probe(conn: Connection): void {
    if (!conn.live) return;
    this.send(conn, { clockProbe: { probeT0Ms: BigInt(this.clock.probe()) } });
    conn.timers.push(setTimeout(() => this.probe(conn), this.clock.nextProbeDelayMs()));
  }

  private receive(conn: Connection, envelope: Envelope): void {
    if (!conn.live) return;
    if (!conn.gotMessage) {
      conn.gotMessage = true;
      this.backoffMs = this.opts.reconnectMinMs ?? 500;
    }
    const receivedAt = this.now();
    if (envelope.clockSample) {
      const { echoT0Ms, issuedAt } = envelope.clockSample;
      if (issuedAt) this.clock.onSample(Number(echoT0Ms), issuedAt.getTime());
      return;
    }
    if (envelope.command) {
      this.handleCommand(envelope.command, receivedAt);
      return;
    }
    if (envelope.deliveryOffer && this.deliveries) {
      void this.deliver(envelope.deliveryOffer);
      return;
    }
    // R11: an unknown body is ignored and logged.
    this.log(`ignored a message with no known body (seq ${envelope.seq})`);
  }

  // --- commands (R1) -----------------------------------------------------

  private handleCommand(command: Command, receivedAt: number): void {
    // 1. A remembered final answer.
    const remembered = command.commandId ? this.memory.get(command.commandId) : undefined;
    if (remembered) {
      this.sendCurrent({ ack: remembered });
      return;
    }
    const reject = (reason: RejectReason, detail: string): void =>
      this.answer(command, AckState.ACK_STATE_REJECTED, reason, detail);
    // 2. Form.
    const invalid = this.formError(command);
    if (invalid) return reject(RejectReason.REJECT_REASON_INVALID, invalid);
    // 3. Supported verb and target (R11).
    const verb = verbOf(command);
    if (!SUPPORTED.has(verb))
      return reject(RejectReason.REJECT_REASON_UNSUPPORTED, "unset or unknown verb");
    if (command.dispatch && command.dispatch.robotMissionName === undefined) {
      return reject(
        RejectReason.REJECT_REASON_UNSUPPORTED,
        "only robot mission files can be dispatched",
      );
    }
    // 4. Expiry.
    const age = this.clock.ageMs(receivedAt, command.issuedAt?.getTime() ?? 0);
    if (age === undefined)
      return reject(
        RejectReason.REJECT_REASON_CLOCK_UNKNOWN,
        "no clock estimate on this connection yet",
      );
    if (age > command.ttlMs)
      return reject(
        RejectReason.REJECT_REASON_EXPIRED,
        `age ${Math.round(age)} ms exceeds ttl ${command.ttlMs} ms`,
      );
    // 5–7 and the state change.
    const t = applyCommand(this.nav, command, { inventory: this.inventory, newId: randomUUID });
    if (t.outcome.kind === "rejected") return reject(t.outcome.reason, t.outcome.detail);
    const before = this.nav;
    this.nav = t.state;
    const runId =
      verb === CommandVerb.COMMAND_VERB_DISPATCH ? (command.dispatch?.runId ?? "") : before.runId;
    this.answer(
      command,
      AckState.ACK_STATE_ACCEPTED,
      RejectReason.REJECT_REASON_UNSPECIFIED,
      "",
      runId,
    );
    if (t.runEnded !== undefined) this.runEnded(t.runEnded, before.runId);
    this.emit(t.events, runId);
    const pending: Pending = { commandId: command.commandId, ttlMs: command.ttlMs, runId };
    if (t.outcome.complete === "now") this.complete(pending);
    else if (t.outcome.complete === "run_end") this.dispatchPending = pending;
    else this.endPending.push(pending);
    this.afterChange();
  }

  private formError(command: Command): string | undefined {
    if (!command.commandId) return "command_id is empty";
    if (!command.issuedAt) return "issued_at is missing";
    if (command.ttlMs <= 0) return "ttl_ms is 0";
    const name = command.dispatch?.robotMissionName;
    if (command.dispatch && name !== undefined && (name === "" || /[/\\]/.test(name))) {
      return "a mission name is a basename, without a path";
    }
    if (
      command.dispatch &&
      command.dispatch.robotMissionName === undefined &&
      !command.dispatch.routeVersion
    ) {
      return "dispatch has no target";
    }
    if (command.reset && (!command.reset.confirmedAt || !command.reset.confirmedByPersonId)) {
      return "reset needs confirmed_by_person_id and confirmed_at";
    }
    return undefined;
  }

  private answer(
    command: Command,
    state: AckState,
    reason: RejectReason,
    detail: string,
    runId = "",
  ): void {
    const ack: CommandAck = {
      commandId: command.commandId,
      state,
      rejectReason: reason,
      detail,
      runId,
    };
    this.memory.remember(ack, command.ttlMs);
    this.sendCurrent({ ack });
  }

  private complete(pending: Pending, result?: MissionResult): void {
    const ack: CommandAck = {
      commandId: pending.commandId,
      state: AckState.ACK_STATE_COMPLETED,
      rejectReason: RejectReason.REJECT_REASON_UNSPECIFIED,
      detail: "",
      runId: pending.runId,
      ...(result !== undefined ? { missionResult: result } : {}),
    };
    this.memory.remember(ack, pending.ttlMs);
    this.sendCurrent({ ack });
  }

  private runEnded(result: MissionResult, runId: string): void {
    // F-18b: every way a run ends (on its own or by a command) closes its uploads.
    if (runId !== "") this.opts.onRunClosed?.(runId, result);
    const pending = this.dispatchPending;
    if (pending && pending.runId === runId) {
      this.dispatchPending = undefined;
      this.complete(pending, result);
    }
  }

  // --- the run ------------------------------------------------------------

  private clearRunTimer(): void {
    if (this.runTimer) clearTimeout(this.runTimer);
    this.runTimer = undefined;
  }

  private scheduleRun(): void {
    this.clearRunTimer();
    const nav = this.nav;
    if (!this.hasRun() || (nav.activity === Activity.ACTIVITY_PAUSED && !nav.ending)) return;
    const ms = nav.ending
      ? (this.opts.endMissionDelayMs ?? 500)
      : nav.activity === Activity.ACTIVITY_INSPECTING
        ? (this.opts.captureMs ?? 100)
        : (this.opts.waypointMs ?? 200);
    this.runTimer = setTimeout(() => {
      this.runTimer = undefined;
      const runId = this.nav.runId;
      const step = stepRun(this.nav);
      this.nav = step.state;
      this.emit(step.events, runId);
      if (step.runEnded !== undefined) this.runEnded(step.runEnded, runId);
      this.afterChange();
      if (step.runEnded !== undefined) this.opts.onRunEnded?.(step.runEnded);
    }, ms);
  }

  private afterChange(): void {
    if (this.nav.activity === Activity.ACTIVITY_IDLE && this.endPending.length) {
      const done = this.endPending;
      this.endPending = [];
      for (const p of done) this.complete(p);
    }
    this.stateChanged();
    this.scheduleRun();
  }

  private stateChanged(): void {
    this.sendCurrent({ state: this.snapshot() });
  }

  /**
   * F-18b: `completed_steps` / `total_steps` as today's agent reports them, when
   * `reportSteps` is set: the steps up to the last navigate reached (stand up and
   * relocate before it), of every step in the mission.
   */
  private stepCounts(nav: NavState): { completedSteps?: number; totalSteps?: number } {
    if (this.opts.reportSteps !== true || !isRunning(nav)) return {};
    const steps = this.inventory.get(nav.mission ?? "")?.steps;
    const total = steps?.total ?? nav.nodes.length;
    const done =
      nav.reached > 0
        ? (steps?.navigateAt[nav.reached - 1] ?? nav.reached - 1) + 1
        : Math.min(2, total);
    return { completedSteps: Math.min(done, total), totalSteps: total };
  }

  /** F-18b: the delivered graph file's `graph_id`, lower-cased, for the running mission. */
  private graphIdOf(missionName: string | undefined): string | null {
    const file = missionName === undefined ? undefined : this.inventory.get(missionName);
    const bytes =
      file?.graphFile === undefined ? undefined : this.deliveries?.graphs.get(file.graphFile);
    if (bytes === undefined) return null;
    try {
      const id = (JSON.parse(bytes.toString("utf8")) as { graph_id?: unknown }).graph_id;
      return typeof id === "string" && id !== "" ? id.toLowerCase() : null;
    } catch {
      return null;
    }
  }

  private emit(events: NavEvent[], runId = this.nav.runId): void {
    const made = events.flatMap((e) => e.captures ?? []);
    if (made.length > 0 && this.opts.onCaptures) {
      const graph = this.graphIdOf(this.nav.mission);
      this.opts.onCaptures(
        runId,
        made.map((c) => ({
          poiRef: graph === null ? `node:${c.node}` : `node:${graph}:${c.node}`,
        })),
      );
    }
    for (const e of events) {
      const buffered = this.events.add(
        {
          eventId: randomUUID(),
          type: e.type,
          runId,
          nodeId: e.nodeId ?? -1,
          nodeName: e.nodeId !== undefined && e.nodeId >= 0 ? `node ${e.nodeId}` : "",
          captureId: e.capture ? randomUUID() : "",
          reason: e.reason ?? "",
        },
        this.boot,
      );
      if (this.sendCurrent({ event: this.events.toWire(buffered, this.boot) }))
        this.events.markSent(buffered);
    }
  }

  // --- telemetry ------------------------------------------------------------

  private snapshot(): StateSnapshot {
    const nav = this.nav;
    const file = nav.mission ? this.inventory.get(nav.mission) : undefined;
    return {
      activity: nav.activity,
      runId: nav.runId,
      mission: file
        ? {
            robotMission: {
              name: file.name,
              sizeBytes: BigInt(Buffer.byteLength(file.content)),
              sha256: file.sha256,
            },
          }
        : undefined,
      missionResult: nav.missionResult,
      progress: {
        reachedWaypoints: isRunning(nav) ? nav.reached : 0,
        totalWaypoints: isRunning(nav) ? nav.nodes.length : 0,
        currentNode: isRunning(nav) && nav.waypoint > 0 ? (nav.nodes[nav.waypoint - 1] ?? -1) : -1,
        targetNode: isRunning(nav) ? (nav.nodes[nav.waypoint] ?? -1) : -1,
        graphId: this.opts.graph?.graphId ?? "sim-graph",
        mapVersion: this.opts.mapVersion ?? 0,
        ...this.stepCounts(nav),
      },
      error:
        nav.activity === Activity.ACTIVITY_ERROR
          ? {
              errorId: nav.errorId,
              reason: nav.errorReason,
              message: this.errorMessage,
              resetRequired: true,
            }
          : undefined,
      battery: {
        socPercent: this.batteryPercent,
        charging: this.isCharging(),
        // Positive while charging, negative while discharging (F-06 wire schema).
        currentMa: this.isCharging() ? 1500 : -1500,
      },
      pose: this.pose(),
      allowedCommands: allowedVerbs(nav),
      paused: nav.activity === Activity.ACTIVITY_PAUSED,
      maintenanceActive: nav.activity === Activity.ACTIVITY_MAINTENANCE,
      maintenanceReason:
        nav.activity === Activity.ACTIVITY_MAINTENANCE ? this.maintenanceReason : "",
      manualRun: nav.manualRun && isRunning(nav),
      ageMs: 0,
      // F-08: Wi-Fi at 80 % unless setLink changed it.
      link: { ...this.link },
    };
  }

  /** A run is in progress: a running activity with a run ID (setActivity clears the ID). */
  private hasRun(): boolean {
    return isRunning(this.nav) && this.nav.runId !== "";
  }

  private isCharging(): boolean {
    return this.charging ?? this.nav.activity === Activity.ACTIVITY_CHARGING;
  }

  private pose(): Envelope["pose"] {
    if (this.opts.pose === "unknown") return { unknown: {}, ageMs: 0 };
    const navigating = this.nav.activity === Activity.ACTIVITY_NAVIGATING;
    const mapVersion = this.opts.mapVersion ?? 0;
    if (this.walker !== undefined) {
      // F-14a: walk the graph for as long as the robot was navigating.
      const now = this.now();
      if (navigating && this.walkClockAt !== undefined) this.walkedMs += now - this.walkClockAt;
      this.walkClockAt = now;
      const p = this.walker.at(this.walkedMs);
      return {
        mapFrame: { xM: p.x, yM: p.y, headingRad: p.heading, mapVersion, confidence: 0.9 },
        ageMs: 0,
      };
    }
    if (navigating) this.x += 0.1;
    return {
      mapFrame: { xM: this.x, yM: 0, headingRad: 0, mapVersion, confidence: 0.9 },
      ageMs: 0,
    };
  }

  private sendPose(conn: Connection): void {
    this.send(conn, { pose: this.pose() });
  }

  /** F-18a: fetch, verify and hold an offer's files, then answer on the current stream. */
  private async deliver(offer: DeliveryOffer): Promise<void> {
    if (!this.deliveries) return;
    const { ack, missions } = await this.deliveries.handle(offer);
    for (const m of missions) this.inventory.set(m.name, missionFile(m));
    if (missions.length > 0) this.sendInventory();
    this.sendCurrent({ deliveryAck: ack });
  }

  private sendInventory(): void {
    const files = listedMissions(this.inventory).map((f) => ({
      name: f.name,
      sizeBytes: BigInt(Buffer.byteLength(f.content)),
      sha256: f.sha256,
    }));
    this.sendCurrent({ inventory: { files, truncated: this.inventory.size > INVENTORY_LIMIT } });
  }
}
