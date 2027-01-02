// One stream's rules with a fake call (F-08 §6): Hello timeout, identity in
// every message, seq, the clock answer and ready, unknown bodies (R11).
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerDuplexStream } from "@grpc/grpc-js";
import {
  Activity,
  AgentKind,
  EventType,
  LinkType,
  type Envelope,
  type Event,
} from "@humanagi/proto";
import { createLogger } from "@humanagi/shared";
import { agentKindName, bodyOf, Connection } from "./connection.js";
import type { EventSink } from "./events.js";
import type { PresenceSink, PresenceTarget } from "./presence.js";
import { Stats } from "./stats.js";

const T = "00000000-0000-4000-8000-0000000000a1";
const R = "00000000-0000-4000-8000-0000000000b1";
const log = createLogger("robot-link-test");
log.level = "silent";

class FakeCall extends EventEmitter {
  written: Envelope[] = [];
  errors: { code: number; details: string }[] = [];
  ended = false;
  constructor() {
    super();
    this.on("error", (e: { code: number; details: string }) => this.errors.push(e));
  }
  write(e: Envelope): boolean {
    this.written.push(e);
    return true;
  }
  end(): void {
    this.ended = true;
  }
}

const env = (seq: number, body: Partial<Envelope>, ids: Partial<Envelope> = {}): Envelope => ({
  messageId: "",
  robotId: "",
  tenantId: "",
  schema: "",
  seq: BigInt(seq),
  sentAt: undefined,
  ...ids,
  ...body,
});

const NOW = new Date("2026-12-25T10:00:00.000Z");

function open() {
  const call = new FakeCall();
  const connected = vi.fn();
  const presence: PresenceSink = {
    connected,
    snapshot: vi.fn(),
    renew: vi.fn(),
    disconnected: vi.fn(),
    moved: vi.fn(),
  };
  const stats = new Stats();
  const ends: string[] = [];
  const received: { target: PresenceTarget; event: Event; at: Date; seq: bigint }[] = [];
  const events: EventSink = {
    received: (target, event, at, seq) => received.push({ target, event, at, seq }),
  };
  const conn = new Connection(
    call as unknown as ServerDuplexStream<Envelope, Envelope>,
    { tenantId: T, robotId: R, fingerprint: "ab", notAfter: new Date(Date.now() + 3_600_000) },
    "5e000000-0000-4000-8000-000000000001",
    { presence, events, stats, log, onEnd: (_c, reason) => ends.push(reason) },
  );
  conn.start();
  return { call, conn, connected, stats, ends, received };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("Connection", () => {
  it("closes a stream that sends no Hello within 5 s", () => {
    const { call, ends } = open();
    vi.advanceTimersByTime(5_000);
    expect(ends).toEqual(["no_hello"]);
    expect(call.errors[0]?.details).toMatch(/Hello/);
  });

  it("answers a ClockProbe at once, becomes ready, and writes presence once", () => {
    const { call, conn, connected } = open();
    call.emit(
      "data",
      env(
        1,
        {
          hello: {
            agentVersion: "x",
            agentKind: 0,
            navBuild: "",
            robotModelCode: "",
            supportedCommands: [],
            features: [],
            signingKeyIds: [],
          },
        },
        { robotId: R, tenantId: T },
      ),
    );
    call.emit("data", env(2, { clockProbe: { probeT0Ms: 42n } }));
    call.emit("data", env(3, { clockProbe: { probeT0Ms: 43n } }));
    expect(conn.ready).toBe(true);
    expect(connected).toHaveBeenCalledTimes(1);
    // Hello named no verbs: the first write stores "not reported" (null).
    expect(connected.mock.calls[0]?.[1]).toBeNull();
    // F-18b: an unspecified agent kind is stored as null.
    expect(connected.mock.calls[0]?.[2]).toMatchObject({ agentKind: null });
    expect(call.written.map((e) => e.clockSample?.echoT0Ms)).toEqual([42n, 43n]);
    expect(call.written.map((e) => e.seq)).toEqual([1n, 2n]);
  });

  it("keeps the latest pose and the snapshot fields telemetry carries forward (F-08 §9)", () => {
    const { call, conn } = open();
    const hello = {
      agentVersion: "x",
      agentKind: 0,
      navBuild: "",
      robotModelCode: "",
      supportedCommands: [],
      features: [],
      signingKeyIds: [],
    };
    call.emit("data", env(1, { hello }));
    vi.setSystemTime(new Date(5_000));
    call.emit(
      "data",
      env(2, {
        state: {
          activity: Activity.ACTIVITY_INSPECTING,
          battery: { socPercent: 64.4, charging: false, currentMa: 0 },
          link: { type: LinkType.LINK_TYPE_WIFI, signalPercent: 80 },
          pose: { unknown: {}, ageMs: 0 },
          allowedCommands: [],
        } as unknown as Envelope["state"],
      }),
    );
    expect(conn.carried).toEqual({
      batteryPercent: 64,
      activity: "inspecting",
      linkType: "wifi",
      signalPercent: 80,
    });
    expect(conn.latestPose).toEqual({ unknown: {}, ageMs: 0 });
    expect(conn.latestPoseAt).toBe(5_000);
    vi.setSystemTime(new Date(6_000));
    const pose = {
      mapFrame: { xM: 1, yM: 2, headingRad: 0, mapVersion: 1, confidence: 1 },
      ageMs: 0,
    };
    call.emit("data", env(3, { pose }));
    expect(conn.latestPose).toEqual(pose);
    expect(conn.latestPoseAt).toBe(6_000);
  });

  it("closes a stream whose message names another robot", () => {
    const { call, ends } = open();
    call.emit(
      "data",
      env(
        1,
        {
          hello: {
            agentVersion: "",
            agentKind: 0,
            navBuild: "",
            robotModelCode: "",
            supportedCommands: [],
            features: [],
            signingKeyIds: [],
          },
        },
        { robotId: "00000000-0000-4000-8000-0000000000ff" },
      ),
    );
    expect(ends).toEqual(["identity_mismatch"]);
    expect(call.errors[0]?.code).toBe(7); // PERMISSION_DENIED
  });

  it("counts a sequence gap without closing", () => {
    const { call, stats, ends } = open();
    call.emit(
      "data",
      env(1, {
        hello: {
          agentVersion: "",
          agentKind: 0,
          navBuild: "",
          robotModelCode: "",
          supportedCommands: [],
          features: [],
          signingKeyIds: [],
        },
      }),
    );
    call.emit("data", env(5, { clockProbe: { probeT0Ms: 1n } }));
    expect(stats.get("seq_gaps")).toBe(1);
    expect(ends).toEqual([]);
  });

  // F-46: events are handed to the event writer, with the read time and seq;
  // the mission inventory is still only counted.
  it("hands each event to the event writer with the time it was read and its seq", () => {
    vi.setSystemTime(NOW);
    const { call, received } = open();
    const event: Event = {
      eventId: "9e000000-0000-4000-8000-000000000001",
      type: EventType.EVENT_TYPE_WAYPOINT_REACHED,
      runId: "run-1",
      nodeId: 2,
      nodeName: "node 2",
      captureId: "",
      reason: "",
      ageMs: 300,
      fromPreviousBoot: false,
    };
    call.emit("data", env(1, { event }));
    call.emit("data", env(2, { inventory: { files: [], truncated: false } }));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ event, at: NOW, seq: 1n });
    expect(received[0]?.target).toMatchObject({ tenantId: T, robotId: R });
  });

  it("logs an unknown body once per stream and ignores it (R11)", () => {
    const { call, stats } = open();
    call.emit("data", env(1, {}));
    call.emit("data", env(2, {}));
    expect(stats.get("unknown_bodies")).toBe(1);
  });

  it("closes at the certificate's expiry", () => {
    const call = new FakeCall();
    const ends: string[] = [];
    const conn = new Connection(
      call as unknown as ServerDuplexStream<Envelope, Envelope>,
      { tenantId: T, robotId: R, fingerprint: "ab", notAfter: new Date(Date.now() + 10_000) },
      "s",
      {
        presence: {
          connected: vi.fn(),
          snapshot: vi.fn(),
          renew: vi.fn(),
          disconnected: vi.fn(),
          moved: vi.fn(),
        },
        events: { received: vi.fn() },
        stats: new Stats(),
        log,
        helloTimeoutMs: 60_000,
        onEnd: (_c, r) => ends.push(r),
      },
    );
    conn.start();
    vi.advanceTimersByTime(10_000);
    expect(ends).toEqual(["certificate_expired"]);
  });
});

describe("bodyOf", () => {
  it("names the set body, or unknown", () => {
    expect(bodyOf(env(1, { pose: {} as Envelope["pose"] }))).toBe("pose");
    expect(bodyOf(env(1, {}))).toBe("unknown");
  });
});

describe("agentKindName (F-18b §6)", () => {
  it("names the three kinds and maps anything else to null", () => {
    expect(agentKindName(AgentKind.AGENT_KIND_V1_AGENT)).toBe("v1_agent");
    expect(agentKindName(AgentKind.AGENT_KIND_SHIM)).toBe("shim");
    expect(agentKindName(AgentKind.AGENT_KIND_SIMULATOR)).toBe("simulator");
    expect(agentKindName(AgentKind.AGENT_KIND_UNSPECIFIED)).toBeNull();
    expect(agentKindName(42 as AgentKind)).toBeNull();
  });
});
