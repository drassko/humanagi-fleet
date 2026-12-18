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
