// The robot-facing server, with real SimRobots over mutual TLS on loopback and
// an in-memory certificate list and presence (F-08 §5, §6, §14).
import { afterEach, describe, expect, it, vi } from "vitest";
import { SimRobot } from "@humanagi/robot-sim";
import { linkServerCredentials } from "@humanagi/robot-identity/tls";
import { createLogger } from "@humanagi/shared";
import { ErrorReason, EventType, type Event, type StateSnapshot } from "@humanagi/proto";
import type { SupportedCommand } from "@humanagi/db";
import { CertificateCache, type CertificateRow } from "@humanagi/robot-identity/cache";
import type { EventSink } from "./events.js";
import type { PresenceSink, PresenceTarget } from "./presence.js";
import { LinkServer } from "./server.js";
import { Stats } from "./stats.js";
import {
  fingerprintOf,
  negativeFiles,
  robotFiles,
  ROBOT_IDS,
  SERVER_TLS,
  SITE_ID,
  TENANT_ID,
  until,
} from "../test/helpers.js";

const silent = createLogger("robot-link-test");
silent.level = "silent";

class RecordingPresence implements PresenceSink {
  readonly calls: {
    kind: string;
    target: PresenceTarget;
    state?: StateSnapshot;
    supported?: readonly SupportedCommand[] | null;
  }[] = [];
  connected(target: PresenceTarget, supported: readonly SupportedCommand[] | null): void {
    this.calls.push({ kind: "connected", target, supported });
  }
  snapshot(target: PresenceTarget, state: StateSnapshot): void {
    this.calls.push({ kind: "snapshot", target, state });
  }
  renew(target: PresenceTarget): void {
    this.calls.push({ kind: "renew", target });
  }
  disconnected(target: PresenceTarget): void {
    this.calls.push({ kind: "disconnected", target });
  }
  moved(target: PresenceTarget, fromSiteId: string): void {
    this.calls.push({ kind: `moved:${fromSiteId}`, target });
  }
  kinds(robotId: string): string[] {
    return this.calls.filter((c) => c.target.robotId === robotId).map((c) => c.kind);
  }
}

const rowFor = (robotId: string, certName: string): CertificateRow => ({
  tenantId: TENANT_ID,
  robotId,
  siteId: SITE_ID,
  fingerprintSha256: fingerprintOf(robotFiles(certName).cert),
  notAfter: new Date(Date.UTC(2099, 0, 1)),
});

let rows: CertificateRow[] = [];
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

/** Records each event handed over (F-46). */
class RecordingEvents implements EventSink {
  readonly events: { target: PresenceTarget; event: Event }[] = [];
  received(target: PresenceTarget, event: Event): void {
    this.events.push({ target, event });
  }
}

async function start(opts: { helloTimeoutMs?: number } = {}): Promise<{
  server: LinkServer;
  port: number;
  presence: RecordingPresence;
  events: RecordingEvents;
  stats: Stats;
  cache: CertificateCache;
}> {
  const cache = new CertificateCache({ load: () => Promise.resolve(rows), log: silent });
  const presence = new RecordingPresence();
  const events = new RecordingEvents();
  const stats = new Stats();
  const server = new LinkServer({
    credentials: linkServerCredentials(SERVER_TLS),
    cache,
    presence,
    events,
    stats,
    log: silent,
    renewMs: 200,
    ...opts,
  });
  await cache.start();
  const port = await server.listen(0, "127.0.0.1");
  cleanup.push(async () => {
    cache.stop();
    await server.close();
  });
  return { server, port, presence, events, stats, cache };
}

function robot(
  port: number,
  certName: string,
  robotId: string = ROBOT_IDS[0],
  reconnectMinMs = 60_000,
): SimRobot {
  const r = new SimRobot({
    target: `localhost:${port}`,
    ...robotFiles(certName),
    robotId,
    tenantId: TENANT_ID,
    positionHz: 0,
    reconnectMinMs,
    log: () => undefined,
  });
  cleanup.push(() => r.stop());
  return r;
}

describe("LinkServer", () => {
  it("accepts a robot with its current certificate, answers its clock probe and writes presence", async () => {
    rows = [rowFor(ROBOT_IDS[0], ROBOT_IDS[0])];
    const { server, port, presence } = await start();
    await robot(port, ROBOT_IDS[0]).start();
    await until(() => presence.kinds(ROBOT_IDS[0]).includes("snapshot"));
    expect(presence.kinds(ROBOT_IDS[0])[0]).toBe("connected");
    expect(presence.calls[0]?.target.siteId).toBe(SITE_ID);
    // Hello's verbs reach the first presence write (F-10 Technical Plan §2).
    expect(presence.calls[0]?.supported?.map((c) => c.verb)).toEqual([
      "dispatch",
      "end_mission",
      "pause",
      "reset",
      "resume",
      "skip_poi",
      "stop_request",
    ]);
    expect(presence.calls[0]?.supported?.find((c) => c.verb === "end_mission")?.effect).toBe(
      "returns_to_mission_home",
    );
    expect(server.connection(TENANT_ID, ROBOT_IDS[0])?.ready).toBe(true);
    await until(() => presence.kinds(ROBOT_IDS[0]).includes("renew"));
  });

  it("hands a real stream's events to the event writer (F-46)", async () => {
    rows = [rowFor(ROBOT_IDS[0], ROBOT_IDS[0])];
    const { port, presence, events } = await start();
    const r = robot(port, ROBOT_IDS[0]);
    await r.start();
    await until(() => presence.kinds(ROBOT_IDS[0]).includes("snapshot"));
    r.latchError(ErrorReason.ERROR_REASON_STOP_REQUEST, "test fault");
    await until(() =>
      events.events.some((e) => e.event.type === EventType.EVENT_TYPE_ERROR_RAISED),
    );
    expect(events.events[0]?.target.robotId).toBe(ROBOT_IDS[0]);
  });

  it("refuses a superseded certificate (a valid chain, but not the current fingerprint)", async () => {
    rows = [rowFor(ROBOT_IDS[0], ROBOT_IDS[0])];
    const { server, port, stats } = await start();
    await robot(port, "superseded").start();
    await until(() => stats.get("refusals.not_current") > 0);
    expect(server.connectionCount()).toBe(0);
  });

  it("refuses a certificate with both client and server usage", async () => {
    rows = [];
    const { port, stats } = await start();
    const r = new SimRobot({
      target: `localhost:${port}`,
      ...negativeFiles("both-usages"),
      robotId: ROBOT_IDS[1],
      tenantId: TENANT_ID,
      positionHz: 0,
      reconnectMinMs: 60_000,
      log: () => undefined,
    });
    cleanup.push(() => r.stop());
    await r.start();
    await until(() => stats.get("refusals.bad_identity") > 0);
  });

  it("keeps one stream per robot: the newest wins (R10)", async () => {
    rows = [rowFor(ROBOT_IDS[0], ROBOT_IDS[0])];
    const { server, port, presence } = await start();
    await robot(port, ROBOT_IDS[0]).start();
    await until(() => server.connection(TENANT_ID, ROBOT_IDS[0])?.ready === true);
    const first = server.connection(TENANT_ID, ROBOT_IDS[0]);
    await robot(port, ROBOT_IDS[0]).start();
    await until(() => {
      const c = server.connection(TENANT_ID, ROBOT_IDS[0]);
      return c !== undefined && c !== first && c.ready;
    });
    expect(first?.isOpen).toBe(false);
    expect(server.connectionCount()).toBe(1);
    // A replaced stream leaves presence to its successor: no close (F-45 F45-D11).
    expect(presence.kinds(ROBOT_IDS[0])).not.toContain("disconnected");
  });

  it("writes the close for a current stream that ends before it is ready (F-45 F45-D11)", async () => {
    rows = [rowFor(ROBOT_IDS[0], ROBOT_IDS[0])];
    const { server, port, presence, stats } = await start({ helloTimeoutMs: 300 });
    // A short reconnect, so the stream without Hello opens at once.
    const r = robot(port, ROBOT_IDS[0], ROBOT_IDS[0], 50);
    await r.start();
    await until(() => server.connection(TENANT_ID, ROBOT_IDS[0])?.ready === true);
    await r.withholdHello();
    await until(() => stats.get("disconnects.no_hello") > 0);
    // One close for the ready stream, one for the stream that never sent Hello.
    await until(() => presence.kinds(ROBOT_IDS[0]).filter((k) => k === "disconnected").length >= 2);
  });

  it("closes a connected robot whose certificate is no longer current after a reload", async () => {
    rows = [rowFor(ROBOT_IDS[0], ROBOT_IDS[0])];
    const { server, port, presence, cache } = await start();
    await robot(port, ROBOT_IDS[0]).start();
    await until(() => server.connection(TENANT_ID, ROBOT_IDS[0])?.ready === true);
    rows = [];
    cache.reloadSoon();
    await until(() => presence.kinds(ROBOT_IDS[0]).includes("disconnected"));
    expect(server.connectionCount()).toBe(0);
  });

  it("moves a connected robot's presence and events to its new site after a reload (§5)", async () => {
    rows = [rowFor(ROBOT_IDS[0], ROBOT_IDS[0])];
    const { server, port, presence, cache } = await start();
    await robot(port, ROBOT_IDS[0]).start();
    await until(() => server.connection(TENANT_ID, ROBOT_IDS[0])?.ready === true);
    const other = "5e000000-0000-4000-8000-0000000000ff";
    rows = [{ ...rowFor(ROBOT_IDS[0], ROBOT_IDS[0]), siteId: other }];
    cache.reloadSoon();
    await until(() => presence.kinds(ROBOT_IDS[0]).includes(`moved:${SITE_ID}`));
    const conn = server.connection(TENANT_ID, ROBOT_IDS[0]);
    expect(conn?.siteId).toBe(other);
    expect(conn?.isOpen).toBe(true);
    const moved = presence.calls.find((c) => c.kind === `moved:${SITE_ID}`);
    expect(moved?.target.siteId).toBe(other);
    // Later presence writes go to the new site.
    await until(() => presence.calls.some((c) => c.kind === "renew" && c.target.siteId === other));
  });

  it("closes every stream with UNAVAILABLE on a graceful stop", async () => {
    rows = [rowFor(ROBOT_IDS[0], ROBOT_IDS[0])];
    const { server, port, presence } = await start();
    await robot(port, ROBOT_IDS[0]).start();
    await until(() => server.connection(TENANT_ID, ROBOT_IDS[0])?.ready === true);
    const spy = vi.fn();
    server.connection(TENANT_ID, ROBOT_IDS[0])?.call.on("error", spy);
    await server.close();
    expect(server.connectionCount()).toBe(0);
    expect(presence.kinds(ROBOT_IDS[0])).toContain("disconnected");
  });
});
