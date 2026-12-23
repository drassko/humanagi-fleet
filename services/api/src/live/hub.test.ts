// Synthetic test data (CLAUDE.md §5.2).
import { LIVE_CLOSE, MemoryLiveBus, type LiveEvent } from "@humanagi/shared/live";
import { describe, expect, it } from "vitest";
import { LiveHub, MAX_BUFFERED_BYTES, POSITION_SKIP_BYTES, type LiveSocket } from "./hub.js";

const TENANT = "7e000000-0000-4000-8000-000000000001";
const SITE = "5a1e0000-0000-4000-8000-000000000001";

function fakeSocket(bufferedAmount: number, tenantId = TENANT) {
  const sent: string[] = [];
  const closed: number[] = [];
  const ws = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount,
    send: (data: string) => sent.push(data),
    close: (code: number) => closed.push(code),
  };
  const socket = {
    ws,
    idHash: Buffer.from("a"),
    tenantId,
    personId: "p",
    requestId: "req-1",
    sites: new Set([SITE]),
  } as unknown as LiveSocket;
  return { socket, sent, closed };
}

const log = { info: () => undefined, warn: () => undefined };
const ping: LiveEvent = {
  v: 1,
  type: "test.ping",
  tenantId: TENANT,
  siteId: SITE,
  at: "2026-12-16T10:00:00.000Z",
};

describe("LiveHub back-pressure", () => {
  it("sends to a socket that keeps up", async () => {
    const bus = new MemoryLiveBus();
    const hub = new LiveHub(bus, log);
    hub.start();
    const s = fakeSocket(0);
    hub.add(s.socket);
    await bus.publish(ping);
    await Promise.resolve();
    expect(s.sent).toEqual([JSON.stringify(ping)]);
  });

  it("closes a socket over 1 MiB of buffered output with 4008, and sends nothing", async () => {
    const bus = new MemoryLiveBus();
    const warned: object[] = [];
    const hub = new LiveHub(bus, { info: () => undefined, warn: (obj) => warned.push(obj) });
    hub.start();
    const s = fakeSocket(MAX_BUFFERED_BYTES + 1);
    hub.add(s.socket);
    await bus.publish(ping);
    await Promise.resolve();
    expect(s.sent).toEqual([]);
    expect(s.closed).toEqual([LIVE_CLOSE.tooSlow]);
    expect(warned).toEqual([
      { event: "live.too_slow", request_id: "req-1", tenant_id: TENANT, person_id: "p" },
    ]);
  });
});

// F-14a: positions go only to sockets that asked for them.
const OTHER_TENANT = "7e000000-0000-4000-8000-000000000002";
const OTHER_SITE = "5a1e0000-0000-4000-8000-000000000002";
const R1 = "0b000000-0000-4000-8000-000000000001";
const R2 = "0b000000-0000-4000-8000-000000000002";
const pose = (robotId: string, siteId = SITE, tenantId = TENANT): LiveEvent => ({
  v: 1,
  type: "robot.pose",
  tenantId,
  siteId,
  robotId,
  pose: { frame: "map", x: 1, y: 2, heading: 0, mapVersion: 3, confidence: 0.9 },
  ageMs: 0,
  at: "2026-12-23T10:00:00.000Z",
});

describe("LiveHub positions (F-14a)", () => {
  function setup() {
    const bus = new MemoryLiveBus();
    const hub = new LiveHub(bus, log);
    hub.start();
    const publish = async (e: LiveEvent) => {
      await bus.publish(e);
      await Promise.resolve();
    };
    const poses = (sent: string[]) =>
      sent.map((m) => JSON.parse(m) as LiveEvent).filter((m) => m.type === "robot.pose");
    return { bus, hub, publish, poses };
  }

  it("sends a site subscription alone no positions, but its other events", async () => {
    const { hub, publish, poses } = setup();
    const s = fakeSocket(0);
    hub.add(s.socket);
    await publish(pose(R1));
    await publish(ping);
    expect(poses(s.sent)).toEqual([]);
    expect(s.sent).toEqual([JSON.stringify(ping)]);
    hub.closeAll();
  });

  it("sends every robot's positions for all, and only the listed robots' for a list", async () => {
    const { hub, publish, poses } = setup();
    const all = fakeSocket(0);
    const one = fakeSocket(0);
    hub.add(all.socket);
    hub.add(one.socket);
    hub.setPositions(all.socket, SITE, "all");
    hub.setPositions(one.socket, SITE, [R1]);
    await publish(pose(R1));
    await publish(pose(R2));
    expect(poses(all.sent).map((e) => e.robotId)).toEqual([R1, R2]);
    expect(poses(one.sent).map((e) => e.robotId)).toEqual([R1]);
    hub.closeAll();
  });

  it("never sends another tenant's or another site's positions", async () => {
    const { hub, publish, poses } = setup();
    const s = fakeSocket(0);
    hub.add(s.socket);
    hub.setPositions(s.socket, SITE, "all");
    await publish(pose(R1, SITE, OTHER_TENANT));
    await publish(pose(R1, OTHER_SITE));
    expect(poses(s.sent)).toEqual([]);
    // Another tenant's socket asking for the same site ID value gets none of this tenant's.
    const other = fakeSocket(0, OTHER_TENANT);
    hub.add(other.socket);
    hub.setPositions(other.socket, SITE, "all");
    await publish(pose(R1));
    expect(poses(other.sent)).toEqual([]);
    expect(poses(s.sent)).toHaveLength(1);
    hub.closeAll();
  });

  it("stops after clearPositions, after the site is dropped, and for a removed socket", async () => {
    const { hub, publish, poses } = setup();
    const a = fakeSocket(0);
    const b = fakeSocket(0);
    const c = fakeSocket(0);
    for (const x of [a, b, c]) {
      hub.add(x.socket);
      hub.setPositions(x.socket, SITE, "all");
    }
    hub.clearPositions(a.socket, SITE);
    b.socket.sites.delete(SITE); // a revoked or unsubscribed site, before its clearPositions
    hub.remove(c.socket);
    await publish(pose(R1));
    expect([poses(a.sent), poses(b.sent), poses(c.sent)]).toEqual([[], [], []]);
    expect(hub.stats().positionSockets).toBe(1); // b, until the route clears it
    hub.clearPositions(b.socket, SITE);
    expect(hub.stats().positionSockets).toBe(0);
    hub.closeAll();
  });

  it("skips positions for a socket over 256 KiB unsent, keeps it open, and counts them", async () => {
    const { hub, publish, poses } = setup();
    const slow = fakeSocket(POSITION_SKIP_BYTES + 1);
    hub.add(slow.socket);
    hub.setPositions(slow.socket, SITE, "all");
    await publish(pose(R1));
    expect(poses(slow.sent)).toEqual([]);
    expect(slow.closed).toEqual([]);
    expect(hub.stats()).toMatchObject({ received: 1, sent: 0, skippedSlow: 1 });
    // Other events keep the 1 MiB rule.
    (slow.socket.ws as { bufferedAmount: number }).bufferedAmount = MAX_BUFFERED_BYTES + 1;
    await publish(pose(R1));
    expect(slow.closed).toEqual([]);
    await publish(ping);
    expect(slow.closed).toEqual([LIVE_CLOSE.tooSlow]);
    hub.closeAll();
  });

  it("serialises an event once, however many sockets get it", async () => {
    const { hub, publish } = setup();
    const counted = async () => {
      const original = JSON.stringify;
      let calls = 0;
      JSON.stringify = ((...args: Parameters<typeof original>) => {
        calls += 1;
        return original(...args);
      }) as typeof JSON.stringify;
      try {
        await publish(pose(R1));
      } finally {
        JSON.stringify = original;
      }
      return calls;
    };
    const a = fakeSocket(0);
    hub.add(a.socket);
    hub.setPositions(a.socket, SITE, "all");
    const withOne = await counted();
    const b = fakeSocket(0);
    hub.add(b.socket);
    hub.setPositions(b.socket, SITE, "all");
    expect(await counted()).toBe(withOne);
    expect(a.sent[1]).toBe(b.sent[0]);
    hub.closeAll();
  });
});
