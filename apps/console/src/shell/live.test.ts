// Synthetic test data (CLAUDE.md §5.2).
import { LIVE_CLOSE } from "@humanagi/shared/live";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveClient, liveSiteKey } from "./live.js";

const SITE_A = "5a1e0000-0000-4000-8000-000000000001";
const SITE_B = "5a1e0000-0000-4000-8000-000000000002";
const TENANT = "7e000000-0000-4000-8000-000000000001";

class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly OPEN = 1;
  readyState = 0;
  sent: unknown[] = [];
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const last = () => FakeSocket.instances[FakeSocket.instances.length - 1] as FakeSocket;

let invalidated: unknown[];
let refetched: unknown[];
let reloads: number;
let logs: string[];
let client: LiveClient;
let statuses: string[];
let siteReloads: (string | null)[];

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  invalidated = [];
  refetched = [];
  reloads = 0;
  logs = [];
  statuses = [];
  siteReloads = [];
  client = new LiveClient({
    queryClient: {
      invalidateQueries: (f?: { queryKey?: unknown }) => {
        invalidated.push(f?.queryKey);
        return Promise.resolve();
      },
      refetchQueries: (f?: { queryKey?: unknown }) => {
        refetched.push(f?.queryKey);
        return Promise.resolve();
      },
    } as never,
    context: () => `tenant:${TENANT}`,
    WebSocketImpl: FakeSocket as never,
    url: (c) => `wss://console.test/v1/live?context=${c}`,
    random: () => 1,
    reload: () => (reloads += 1),
    log: (m: string) => logs.push(m),
    registry: { "test.ping": () => [["ping"]] },
    onStatus: (s) => statuses.push(s),
    onSiteReload: (s) => siteReloads.push(s),
  });
});

afterEach(() => {
  client.stop();
  vi.useRealTimers();
});

/** Connects and completes the server's ready. */
function connected(): FakeSocket {
  const ws = last();
  ws.open();
  ws.receive({ type: "ready" });
  return ws;
}

describe("LiveClient", () => {
  it("reports live on ready and paused when the socket closes (F-10)", () => {
    client.start();
    connected();
    expect(statuses).toEqual(["live"]);
    last().serverClose(1011);
    expect(statuses).toEqual(["live", "paused"]);
  });

  it("reports each site reload: subscribed and revoked by site, resync as null (F-10)", () => {
    client.watch(SITE_A);
    client.watch(SITE_B);
    client.start();
    const ws = connected();
    ws.receive({ type: "subscribed", site: SITE_A });
    ws.receive({ type: "subscribed", site: SITE_B });
    ws.receive({ type: "revoked", site: SITE_B });
    ws.receive({ type: "resync" });
    expect(siteReloads).toEqual([SITE_A, SITE_B, SITE_B, null]);
  });

  it("passes the whole event to the registry, with its robot ID (F-10)", () => {
    const seen: unknown[] = [];
    client.stop();
    client = new LiveClient({
      queryClient: {
        invalidateQueries: () => Promise.resolve(),
        refetchQueries: () => Promise.resolve(),
      } as never,
      context: () => `tenant:${TENANT}`,
      WebSocketImpl: FakeSocket as never,
      url: (c) => `wss://console.test/v1/live?context=${c}`,
      registry: { "robot.state": (e) => (seen.push(e.robotId), []) },
    });
    client.watch(SITE_A);
    client.start();
    const ws = connected();
    ws.receive({ type: "subscribed", site: SITE_A });
    const robotId = "0b000000-0000-4000-8000-000000000001";
    ws.receive({
      v: 1,
      type: "robot.state",
      tenantId: TENANT,
      siteId: SITE_A,
      robotId,
      at: "2026-12-18T10:00:00Z",
    });
    expect(seen).toEqual([robotId]);
  });

  it("connects with the tab's context and subscribes the watched sites on ready", () => {
    client.watch(SITE_A);
    client.start();
    expect(last().url).toBe(`wss://console.test/v1/live?context=tenant:${TENANT}`);
    const ws = connected();
    expect(ws.sent).toEqual([{ op: "subscribe", site: SITE_A }]);
  });

  it("reloads a site's queries when its subscription arrives, not when the socket opens", () => {
    client.watch(SITE_A);
    client.start();
    const ws = connected();
    expect(invalidated).toEqual([]);
    ws.receive({ type: "subscribed", site: SITE_A });
    expect(invalidated).toEqual([liveSiteKey(SITE_A)]);
  });

  it("reloads again after a reconnect, even if an event arrived before the subscription", () => {
    client.watch(SITE_A);
    client.start();
    connected().receive({ type: "subscribed", site: SITE_A });
    last().serverClose(1006);
    vi.advanceTimersByTime(1_000);
    const ws = connected();
    // An event before `subscribed` on the new socket is ignored; the reload covers it.
    ws.receive({
      v: 1,
      type: "test.ping",
      tenantId: TENANT,
      siteId: SITE_A,
      at: "2026-12-16T10:00:00Z",
    });
    expect(invalidated).toEqual([liveSiteKey(SITE_A)]);
    ws.receive({ type: "subscribed", site: SITE_A });
    expect(invalidated).toEqual([liveSiteKey(SITE_A), liveSiteKey(SITE_A)]);
  });

  it("refreshes the registry's queries for an event of a subscribed site only", () => {
    client.watch(SITE_A);
    client.start();
    const ws = connected();
    ws.receive({ type: "subscribed", site: SITE_A });
    invalidated = [];
    ws.receive({
      v: 1,
      type: "test.ping",
      tenantId: TENANT,
      siteId: SITE_B,
      at: "2026-12-16T10:00:00Z",
    });
    ws.receive({
      v: 1,
      type: "test.ping",
      tenantId: TENANT,
      siteId: SITE_A,
      at: "2026-12-16T10:00:00Z",
    });
    expect(invalidated).toEqual([["ping"]]);
  });

  it("reloads every watched site on resync", () => {
    client.watch(SITE_A);
    client.watch(SITE_B);
    client.start();
    const ws = connected();
    ws.receive({ type: "resync" });
    expect(invalidated).toEqual([liveSiteKey(SITE_A), liveSiteKey(SITE_B)]);
  });

  it("drops a revoked site and reloads it", () => {
    client.watch(SITE_A);
    client.start();
    const ws = connected();
    ws.receive({ type: "subscribed", site: SITE_A });
    invalidated = [];
    ws.receive({ type: "revoked", site: SITE_A });
    ws.receive({
      v: 1,
      type: "test.ping",
      tenantId: TENANT,
      siteId: SITE_A,
      at: "2026-12-16T10:00:00Z",
    });
    expect(invalidated).toEqual([liveSiteKey(SITE_A)]);
  });

  it("sends nothing before ready, then one subscribe at a time", () => {
    const sites = Array.from(
      { length: 12 },
      (_, i) => `5a1e0000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`,
    );
    client.start();
    const ws = last();
    ws.open();
    for (const site of sites) client.watch(site);
    expect(ws.sent).toEqual([]);
    ws.receive({ type: "ready" });
    expect(ws.sent).toEqual([{ op: "subscribe", site: sites[0] }]);
    for (const [i, site] of sites.entries()) {
      ws.receive(
        i % 2 === 0 ? { type: "subscribed", site } : { type: "refused", site, reason: "forbidden" },
      );
    }
    expect(ws.sent).toEqual(sites.map((site) => ({ op: "subscribe", site })));
  });

  it("subscribes the watched sites again, one at a time, after a reconnect", () => {
    client.watch(SITE_A);
    client.watch(SITE_B);
    client.start();
    connected().receive({ type: "subscribed", site: SITE_A });
    last().serverClose(LIVE_CLOSE.serverError);
    vi.advanceTimersByTime(1_000);
    const ws = connected();
    expect(ws.sent).toEqual([{ op: "subscribe", site: SITE_A }]);
    ws.receive({ type: "subscribed", site: SITE_A });
    expect(ws.sent).toEqual([
      { op: "subscribe", site: SITE_A },
      { op: "subscribe", site: SITE_B },
    ]);
  });

  it("unsubscribes when the last watch of a site ends", () => {
    client.start();
    const ws = connected();
    const stopA = client.watch(SITE_A);
    const stopA2 = client.watch(SITE_A);
    stopA();
    expect(ws.sent).toEqual([{ op: "subscribe", site: SITE_A }]);
    stopA2();
    expect(ws.sent).toEqual([
      { op: "subscribe", site: SITE_A },
      { op: "unsubscribe", site: SITE_A },
    ]);
  });

  it("logs no refusal for a cancelled check, even when the site is watched again, and resubscribes", () => {
    client.start();
    const ws = connected();
    const stop = client.watch(SITE_A);
    stop(); // during the check: the server cancels it
    client.watch(SITE_A); // a quick remount
    expect(ws.sent).toEqual([
      { op: "subscribe", site: SITE_A },
      { op: "unsubscribe", site: SITE_A },
    ]);
    ws.receive({ type: "refused", site: SITE_A, reason: "cancelled" });
    expect(logs).toEqual([]);
    expect(ws.sent).toEqual([
      { op: "subscribe", site: SITE_A },
      { op: "unsubscribe", site: SITE_A },
      { op: "subscribe", site: SITE_A },
    ]);
    // A real refusal afterwards is still reported.
    ws.receive({ type: "refused", site: SITE_A, reason: "forbidden" });
    expect(logs).toEqual([`live updates refused for site ${SITE_A}`]);
  });

  it("backs off 1 s, 2 s, 4 s … to 30 s", () => {
    client.start();
    const delays: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const before = FakeSocket.instances.length;
      last().serverClose(1006);
      let waited = 0;
      while (FakeSocket.instances.length === before) {
        vi.advanceTimersByTime(250);
        waited += 250;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  });

  it("asks /v1/me after three closes in a row before ready (a refused handshake is 1006)", () => {
    client.start();
    for (let i = 0; i < 3; i += 1) {
      last().serverClose(1006);
      vi.advanceTimersByTime(30_000);
    }
    expect(refetched).toEqual([["me"]]);
  });

  it("asks /v1/me on 4401 and retries after 30 s", () => {
    client.start();
    connected().serverClose(LIVE_CLOSE.unauthenticated);
    expect(refetched).toEqual([["me"]]);
    const before = FakeSocket.instances.length;
    vi.advanceTimersByTime(29_000);
    expect(FakeSocket.instances.length).toBe(before);
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.instances.length).toBe(before + 1);
  });

  it("reloads the page on 4409, as REST does for session-changed", () => {
    client.start();
    connected().serverClose(LIVE_CLOSE.sessionChanged);
    expect(reloads).toBe(1);
  });

  it("retries every 30 s on 4429", () => {
    client.start();
    connected().serverClose(LIVE_CLOSE.tooManySockets);
    const before = FakeSocket.instances.length;
    vi.advanceTimersByTime(30_000);
    expect(FakeSocket.instances.length).toBe(before + 1);
  });

  it.each([LIVE_CLOSE.wrongAuthority, LIVE_CLOSE.badMessage])("stops on %i", (code) => {
    client.start();
    connected().serverClose(code);
    const before = FakeSocket.instances.length;
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances.length).toBe(before);
  });
});

// F-14a Technical Plan §2: position requests, the feature list and pose routing.
describe("LiveClient positions (F-14a)", () => {
  const R = (n: number) => `7b000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const ops = (ws: FakeSocket) =>
    ws.sent.filter(
      (m) =>
        (m as { op: string }).op === "positions" || (m as { op: string }).op === "positions-off",
    );
  /** Connects with the positions feature and subscribes SITE_A, which a page watches. */
  function liveA(): FakeSocket {
    client.watch(SITE_A);
    client.start();
    const ws = last();
    ws.open();
    ws.receive({ type: "ready", features: ["positions"] });
    ws.receive({ type: "subscribed", site: SITE_A });
    return ws;
  }
  const pose = (robotId: string, ageMs = 500) => ({
    v: 1,
    type: "robot.pose",
    tenantId: TENANT,
    siteId: SITE_A,
    robotId,
    at: "2026-12-23T10:00:01.000Z",
    ageMs,
    pose: { frame: "map", x: 1, y: 2, heading: 0.5, mapVersion: 0, confidence: 0.9 },
  });

  it("has no features before ready, the server's after it, and none after a close", () => {
    expect(client.features()).toEqual([]);
    client.start();
    last().open();
    last().receive({ type: "ready", features: ["positions", 7] });
    expect(client.features()).toEqual(["positions"]);
    last().serverClose(1011);
    expect(client.features()).toEqual([]);
  });

  it("watches the site and asks only after its subscribed", () => {
    client.start();
    const ws = last();
    ws.open();
    ws.receive({ type: "ready", features: ["positions"] });
    client.positions(SITE_A, [R(2), R(1)], () => undefined);
    expect(ws.sent).toEqual([{ op: "subscribe", site: SITE_A }]);
    ws.receive({ type: "subscribed", site: SITE_A });
    expect(ops(ws)).toEqual([{ op: "positions", site: SITE_A, robots: [R(1), R(2)] }]);
  });

  it("stops positions and ends its watch on release", () => {
    client.start();
    const ws = last();
    ws.open();
    ws.receive({ type: "ready", features: ["positions"] });
    const release = client.positions(SITE_A, [R(1)], () => undefined);
    ws.receive({ type: "subscribed", site: SITE_A });
    release();
    release();
    expect(ws.sent.slice(-2)).toEqual([
      { op: "positions-off", site: SITE_A },
      { op: "unsubscribe", site: SITE_A },
    ]);
  });

  it("never asks a server without the positions feature", () => {
    client.positions(SITE_A, "all", () => undefined);
    client.start();
    const ws = connected();
    ws.receive({ type: "subscribed", site: SITE_A });
    expect(ops(ws)).toEqual([]);
  });

  it("sends the union of the pages' robots, all when one page asks for all, and when it changes", () => {
    const ws = liveA();
    const a = client.positions(SITE_A, [R(1)], () => undefined);
    const b = client.positions(SITE_A, [R(2), R(1)], () => undefined);
    const c = client.positions(SITE_A, "all", () => undefined);
    c();
    b();
    // The same list again is not sent again.
    const d = client.positions(SITE_A, [R(1)], () => undefined);
    d();
    a();
    expect(ops(ws)).toEqual([
      { op: "positions", site: SITE_A, robots: [R(1)] },
      { op: "positions", site: SITE_A, robots: [R(1), R(2)] },
      { op: "positions", site: SITE_A },
      { op: "positions", site: SITE_A, robots: [R(1), R(2)] },
      { op: "positions", site: SITE_A, robots: [R(1)] },
      { op: "positions-off", site: SITE_A },
    ]);
  });

  it("asks for all when the union passes 50 robots", () => {
    const ws = liveA();
    client.positions(
      SITE_A,
      Array.from({ length: 51 }, (_, i) => R(i)),
      () => undefined,
    );
    expect(ops(ws)).toEqual([{ op: "positions", site: SITE_A }]);
  });

  it("asks again after a reconnect and after a revoke followed by subscribed", () => {
    client.positions(SITE_A, [R(1)], () => undefined);
    const ws = liveA();
    ws.receive({ type: "revoked", site: SITE_A });
    ws.receive({ type: "subscribed", site: SITE_A });
    expect(ops(ws)).toHaveLength(2);
    ws.serverClose(1011);
    vi.advanceTimersByTime(1_000);
    const again = last();
    again.open();
    again.receive({ type: "ready", features: ["positions"] });
    again.receive({ type: "subscribed", site: SITE_A });
    expect(ops(again)).toEqual([{ op: "positions", site: SITE_A, robots: [R(1)] }]);
  });

  it("gives each page only its robots' positions, timed by the robot, and never invalidates a query", () => {
    const ws = liveA();
    const one: string[] = [];
    const all: number[] = [];
    client.positions(SITE_A, [R(1)], (p) => one.push(p.robotId));
    client.positions(SITE_A, "all", (p) => all.push(p.at));
    invalidated = [];
    ws.receive(pose(R(1)));
    ws.receive(pose(R(2), 1_000));
    expect(one).toEqual([R(1)]);
    expect(all).toEqual([
      Date.parse("2026-12-23T10:00:01.000Z") - 500,
      Date.parse("2026-12-23T10:00:00.000Z"),
    ]);
    expect(invalidated).toEqual([]);
  });

  it("logs a refusal once per site per connection and keeps the subscribe queue going", () => {
    client.watch(SITE_B);
    const ws = liveA();
    client.positions(SITE_A, [R(1)], () => undefined);
    ws.receive({ type: "positions-refused", site: SITE_A, reason: "not-subscribed" });
    ws.receive({ type: "positions-refused", site: SITE_A, reason: "not-subscribed" });
    expect(logs).toEqual([`live positions refused for site ${SITE_A}`]);
    // SITE_B's subscribe is still in flight: a refusal is not its answer.
    ws.receive({ type: "subscribed", site: SITE_B });
    expect(ws.sent.filter((m) => (m as { op: string }).op === "subscribe")).toHaveLength(2);
  });
});
