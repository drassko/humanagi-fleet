// Synthetic test data (CLAUDE.md §5.2).
import { LIVE_CLOSE, MemoryLiveBus, type LiveEvent } from "@humanagi/shared/live";
import { describe, expect, it } from "vitest";
import { LiveHub, MAX_BUFFERED_BYTES, type LiveSocket } from "./hub.js";

const TENANT = "7e000000-0000-4000-8000-000000000001";
const SITE = "5a1e0000-0000-4000-8000-000000000001";

function fakeSocket(bufferedAmount: number) {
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
    tenantId: TENANT,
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
