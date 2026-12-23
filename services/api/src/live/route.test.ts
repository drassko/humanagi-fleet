// Synthetic test data: not real people, tenants or sites (CLAUDE.md §5.2).
/**
 * `GET /v1/live` over the in-memory database and bus (F-09): the cross-site
 * check before the upgrade, the close codes after it, subscriptions filtered
 * by tenant and site, the re-check, and sockets closed when `api` ends a session.
 */
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import { LIVE_CLOSE, MemoryLiveBus, type LiveEvent } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Grant } from "@humanagi/shared/access";
import type { Query } from "../db/index.js";
import { buildServer } from "../server.js";
import {
  FakeDb,
  fakePlatformSession,
  fakeTenantSession,
  TEST_AUTH,
  TEST_ORIGIN,
} from "../testing/fakes.js";
import { hashSessionId } from "../auth/session.js";
import { MAX_SITES_PER_SOCKET, MAX_SOCKETS_PER_SESSION } from "./route.js";

const SITE_A = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const SITE_B = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";

type Ws = Awaited<ReturnType<FastifyInstance["injectWS"]>>;
interface Client {
  ws: Ws;
  messages: unknown[];
  closed: Promise<number>;
  send(message: unknown): void;
  /** Resolves with the first message matching `predicate`. */
  next(
    predicate: (m: Record<string, unknown>) => boolean,
    ms?: number,
  ): Promise<Record<string, unknown>>;
}

let app: FastifyInstance;
let db: FakeDb;
let bus: MemoryLiveBus;
let tenantA: string;
let tenantB: string;
/** Sites per tenant, answered by the fake's site lookup (row-level security's stand-in). */
let sites: Map<string, Set<string>>;
/** Site lookups: only a subscribe check runs one. */
let siteLookups: number;
let txDelayMs: number;
/** When set, every tenant transaction fails, as the database would. */
let txFails: boolean;

beforeEach(async () => {
  db = new FakeDb();
  bus = new MemoryLiveBus(encodeLiveEvent);
  tenantA = db.addTenant("Tenant A (synthetic)").tenantId;
  tenantB = db.addTenant("Tenant B (synthetic)").tenantId;
  sites = new Map([
    [tenantA, new Set([SITE_A, SITE_B])],
    [tenantB, new Set([SITE_A])], // the same ID value in another tenant
  ]);
  siteLookups = 0;
  txDelayMs = 0;
  txFails = false;
  // The fake knows the transaction's tenant only here: wrap tx to answer the site lookup.
  const tx = db.tx.bind(db);
  db.tx = async <T>(
    ctx: { tenantId: string; personId?: string },
    fn: (q: Query) => Promise<T>,
  ): Promise<T> => {
    if (txDelayMs > 0) await new Promise((r) => setTimeout(r, txDelayMs));
    if (txFails) throw new Error("database unavailable (test)");
    const previous = db.onQuery;
    db.onQuery = (text, params) => {
      if (text.includes("FROM app.sites WHERE id")) {
        siteLookups += 1;
        return sites.get(ctx.tenantId)?.has(String(params[0])) ? [{ one: 1 }] : [];
      }
      return previous?.(text, params);
    };
    try {
      return await tx(ctx, fn);
    } finally {
      if (previous) db.onQuery = previous;
      else delete db.onQuery;
    }
  };
  await start({ recheckMs: 100 });
});

/** Builds the server; a test that must not be helped by the re-check rebuilds it with a long one. */
async function start(timings: { recheckMs: number }): Promise<void> {
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    live: { bus, timings },
  });
  await app.ready();
}

/** No re-check within a test: only an immediate close can close the socket. */
async function withoutRecheck(): Promise<void> {
  await app.close();
  await start({ recheckMs: 600_000 });
}

afterEach(async () => {
  await app.close();
});

const session = (tenantId: string, grants: Grant[] = [{ role: "tenant_admin", siteId: null }]) =>
  fakeTenantSession(db, { tenantId, grants });

async function connect(headers: Record<string, string>, context?: string): Promise<Client> {
  const path =
    context === undefined ? "/v1/live" : `/v1/live?context=${encodeURIComponent(context)}`;
  const messages: unknown[] = [];
  const waiters: {
    predicate: (m: Record<string, unknown>) => boolean;
    resolve: (m: Record<string, unknown>) => void;
  }[] = [];
  let resolveClosed!: (code: number) => void;
  const closed = new Promise<number>((resolve) => (resolveClosed = resolve));
  // Listeners go on before the handshake completes: the server may send at once.
  const ws = await app.injectWS(
    path,
    { headers: { origin: TEST_ORIGIN, ...headers } },
    {
      onInit: (socket) => {
        socket.on("message", (data: Buffer) => {
          const m = JSON.parse(data.toString()) as Record<string, unknown>;
          messages.push(m);
          for (const w of [...waiters]) {
            if (w.predicate(m)) {
              waiters.splice(waiters.indexOf(w), 1);
              w.resolve(m);
            }
          }
        });
        socket.on("close", (code: number) => resolveClosed(code));
      },
    },
  );
  return {
    ws,
    messages,
    closed,
    send: (message) => ws.send(typeof message === "string" ? message : JSON.stringify(message)),
    next: (predicate, ms = 2_000) =>
      new Promise((resolve, reject) => {
        const found = messages.find((m) => predicate(m as Record<string, unknown>));
        if (found) return resolve(found as Record<string, unknown>);
        waiters.push({ predicate, resolve });
        setTimeout(
          () => reject(new Error(`no matching message in ${ms} ms: ${JSON.stringify(messages)}`)),
          ms,
        );
      }),
  };
}

const ready = (c: Client) => c.next((m) => m["type"] === "ready");
const subscribed = (c: Client, site: string) =>
  c.next((m) => m["type"] === "subscribed" && m["site"] === site);
const event = (tenantId: string, siteId: string): LiveEvent => ({
  v: 1,
  type: "test.ping",
  tenantId,
  siteId,
  at: new Date().toISOString(),
});
const quiet = (ms = 150) => new Promise((r) => setTimeout(r, ms));

describe("before the upgrade: the cross-site check", () => {
  it.each([
    ["a foreign Origin", { origin: "https://evil.example.test" }],
    ["Sec-Fetch-Site: cross-site", { "sec-fetch-site": "cross-site" }],
    ["no Origin", { origin: "" }],
  ])("refuses %s with 403 and no upgrade", async (_name, headers) => {
    const s = session(tenantA);
    await expect(
      app.injectWS(`/v1/live?context=tenant:${tenantA}`, {
        headers: { origin: TEST_ORIGIN, ...s.headers, ...headers },
      }),
    ).rejects.toThrow(/403/);
  });

  it("answers a plain GET without Origin with the cross-site problem", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/live" });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ type: string }>().type).toBe("urn:humanagi:problem:cross-site");
  });
});

describe("after the upgrade: the close codes", () => {
  it("closes with 4401 without a session", async () => {
    const c = await connect({}, `tenant:${tenantA}`);
    expect(await c.closed).toBe(LIVE_CLOSE.unauthenticated);
  });

  it("closes with 4401, and deletes the session, when it has ended", async () => {
    const s = session(tenantA);
    const cookie = s.headers.cookie?.split("=")[1] ?? "";
    const key = hashSessionId(cookie).toString("hex");
    const row = db.sessions.get(key);
    if (row) row.expiresAt = new Date(Date.now() - 1_000);
    const c = await connect(s.headers, `tenant:${tenantA}`);
    expect(await c.closed).toBe(LIVE_CLOSE.unauthenticated);
    expect(db.sessions.has(key)).toBe(false);
  });

  it("closes with 4403 for a platform session", async () => {
    const p = fakePlatformSession(db, {});
    const c = await connect(p.headers, "platform");
    expect(await c.closed).toBe(LIVE_CLOSE.wrongAuthority);
  });

  it.each([undefined, "tenant:00000000-0000-4000-8000-000000000000"])(
    "closes with 4409 for the context %s",
    async (context) => {
      const s = session(tenantA);
      const c = await connect(s.headers, context);
      expect(await c.closed).toBe(LIVE_CLOSE.sessionChanged);
    },
  );

  it(`closes the socket after ${MAX_SOCKETS_PER_SESSION} with 4429`, async () => {
    const s = session(tenantA);
    const open: Client[] = [];
    for (let i = 0; i < MAX_SOCKETS_PER_SESSION; i += 1) {
      const c = await connect(s.headers, `tenant:${tenantA}`);
      await ready(c);
      open.push(c);
    }
    const extra = await connect(s.headers, `tenant:${tenantA}`);
    expect(await extra.closed).toBe(LIVE_CLOSE.tooManySockets);
    for (const c of open) c.ws.close();
  });

  it.each([
    ["not JSON", "{"],
    ["an unknown op", { op: "drop", site: SITE_A }],
    ["a site that is not a UUID", { op: "subscribe", site: "site-a" }],
  ])("closes with 4400 for %s", async (_name, message) => {
    const s = session(tenantA);
    const c = await connect(s.headers, `tenant:${tenantA}`);
    await ready(c);
    c.send(message);
    expect(await c.closed).toBe(LIVE_CLOSE.badMessage);
  });
});

describe("positions (F-14a)", () => {
  const R1 = "0b000000-0000-4000-8000-000000000001";
  const R2 = "0b000000-0000-4000-8000-000000000002";
  const pose = (tenantId: string, siteId: string, robotId: string): LiveEvent => ({
    v: 1,
    type: "robot.pose",
    tenantId,
    siteId,
    robotId,
    pose: { frame: "map", x: 1, y: 2, heading: 0, mapVersion: 3, confidence: 0.9 },
    ageMs: 0,
    at: new Date().toISOString(),
  });
  const poses = (c: Client) =>
    c.messages.filter((m) => (m as { type: string }).type === "robot.pose") as LiveEvent[];

  it("lists positions among the features in ready", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    expect(await ready(c)).toEqual({ type: "ready", features: ["positions"] });
  });

  it("sends no positions to a site subscription alone", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    c.send({ op: "subscribe", site: SITE_A });
    await subscribed(c, SITE_A);
    await bus.publish(pose(tenantA, SITE_A, R1));
    await bus.publish(event(tenantA, SITE_A));
    await c.next((m) => m["type"] === "test.ping");
    await quiet();
    expect(poses(c)).toEqual([]);
  });

  it("answers positions and sends that site's positions, all or only the listed robots", async () => {
    const all = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    const one = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    for (const c of [all, one]) {
      await ready(c);
      c.send({ op: "subscribe", site: SITE_A });
      await subscribed(c, SITE_A);
    }
    all.send({ op: "positions", site: SITE_A });
    one.send({ op: "positions", site: SITE_A, robots: [R1] });
    for (const c of [all, one]) {
      expect(await c.next((m) => m["type"] === "positions")).toEqual({
        type: "positions",
        site: SITE_A,
      });
    }
    await bus.publish(pose(tenantA, SITE_A, R1));
    await bus.publish(pose(tenantA, SITE_A, R2));
    await bus.publish(pose(tenantB, SITE_A, R1)); // another tenant, the same site ID value
    await bus.publish(pose(tenantA, SITE_B, R1)); // a site not subscribed
    await all.next((m) => m["type"] === "robot.pose" && m["robotId"] === R2);
    await quiet();
    expect(poses(all).map((e) => [e.tenantId, e.siteId, e.robotId])).toEqual([
      [tenantA, SITE_A, R1],
      [tenantA, SITE_A, R2],
    ]);
    expect(poses(one).map((e) => e.robotId)).toEqual([R1]);
  });

  it("refuses positions for a site not subscribed, without answering a pending subscribe", async () => {
    await withoutRecheck();
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    txDelayMs = 100; // the subscribe's check is still running
    c.send({ op: "subscribe", site: SITE_A });
    c.send({ op: "positions", site: SITE_A });
    expect(await c.next((m) => m["type"] === "positions-refused")).toEqual({
      type: "positions-refused",
      site: SITE_A,
      reason: "not-subscribed",
    });
    expect(await subscribed(c, SITE_A)).toEqual({ type: "subscribed", site: SITE_A });
    expect(c.messages.filter((m) => (m as { type: string }).type === "refused")).toEqual([]);
  });

  it("stops positions after positions-off and after an unsubscribe", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    c.send({ op: "subscribe", site: SITE_A });
    await subscribed(c, SITE_A);
    c.send({ op: "positions", site: SITE_A });
    await c.next((m) => m["type"] === "positions");
    c.send({ op: "positions-off", site: SITE_A });
    await quiet();
    await bus.publish(pose(tenantA, SITE_A, R1));
    await quiet();
    expect(poses(c)).toEqual([]);
    c.send({ op: "positions", site: SITE_A });
    await c.next((m) => m["type"] === "positions");
    c.send({ op: "unsubscribe", site: SITE_A });
    await quiet();
    c.send({ op: "subscribe", site: SITE_A }); // a new subscription asks again
    await quiet();
    await bus.publish(pose(tenantA, SITE_A, R1));
    await quiet();
    expect(poses(c)).toEqual([]);
  });

  it("stops positions when the re-check revokes the site", async () => {
    const manager = session(tenantA, [{ role: "site_manager", siteId: SITE_A }]);
    const c = await connect(manager.headers, `tenant:${tenantA}`);
    await ready(c);
    c.send({ op: "subscribe", site: SITE_A });
    await subscribed(c, SITE_A);
    c.send({ op: "positions", site: SITE_A });
    await c.next((m) => m["type"] === "positions");
    db.member(tenantA, manager.personId, "active", [{ role: "site_manager", siteId: SITE_B }]);
    await c.next((m) => m["type"] === "revoked");
    await bus.publish(pose(tenantA, SITE_A, R1));
    await quiet();
    expect(poses(c)).toEqual([]);
  });

  it("closes with 4400 for a list of more than 50 robots (the console sends all instead)", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    c.send({ op: "subscribe", site: SITE_A });
    await subscribed(c, SITE_A);
    c.send({
      op: "positions",
      site: SITE_A,
      robots: Array.from({ length: 51 }, () => randomUUID()),
    });
    expect(await c.closed).toBe(LIVE_CLOSE.badMessage);
  });
});

describe("subscriptions", () => {
  it("delivers a subscribed site's events, and nothing for other sites or tenants", async () => {
    const a = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(a);
    a.send({ op: "subscribe", site: SITE_A });
    await subscribed(a, SITE_A);

    await bus.publish(event(tenantA, SITE_B)); // another site
    await bus.publish(event(tenantB, SITE_A)); // another tenant, the same site ID value
    await bus.publish(event(tenantA, SITE_A));
    const got = await a.next((m) => m["type"] === "test.ping");
    expect(got).toMatchObject({ tenantId: tenantA, siteId: SITE_A });
    await quiet();
    expect(a.messages.filter((m) => (m as { type: string }).type === "test.ping")).toHaveLength(1);
  });

  it("refuses a site the person may not view, and one that does not exist in the tenant", async () => {
    const manager = session(tenantA, [{ role: "site_manager", siteId: SITE_A }]);
    const c = await connect(manager.headers, `tenant:${tenantA}`);
    await ready(c);
    c.send({ op: "subscribe", site: SITE_B });
    expect(await c.next((m) => m["site"] === SITE_B)).toEqual({
      type: "refused",
      site: SITE_B,
      reason: "forbidden",
    });

    const b = await connect(session(tenantB).headers, `tenant:${tenantB}`);
    await ready(b);
    b.send({ op: "subscribe", site: SITE_B }); // tenant A's site, unknown in tenant B
    expect(await b.next((m) => m["site"] === SITE_B)).toEqual({
      type: "refused",
      site: SITE_B,
      reason: "forbidden",
    });
  });

  it(`refuses a site beyond ${MAX_SITES_PER_SOCKET} with reason limit`, async () => {
    const many = Array.from({ length: MAX_SITES_PER_SOCKET + 1 }, () => randomUUID());
    for (const site of many) sites.get(tenantA)?.add(site);
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    for (const site of many.slice(0, MAX_SITES_PER_SOCKET)) {
      c.send({ op: "subscribe", site });
      await subscribed(c, site);
    }
    const last = many[MAX_SITES_PER_SOCKET] ?? "";
    c.send({ op: "subscribe", site: last });
    expect(await c.next((m) => m["site"] === last)).toEqual({
      type: "refused",
      site: last,
      reason: "limit",
    });
  });

  it("answers a repeated subscribe without database work", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    c.send({ op: "subscribe", site: SITE_A });
    await subscribed(c, SITE_A);
    const before = siteLookups;
    c.send({ op: "subscribe", site: SITE_A });
    await c.next(
      () => c.messages.filter((x) => (x as { type: string }).type === "subscribed").length === 2,
    );
    expect(siteLookups).toBe(before);
  });

  it("closes with 4400 when more than the queue limit waits behind a slow check", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    txDelayMs = 300;
    for (let i = 0; i < 12; i += 1) c.send({ op: "subscribe", site: randomUUID() });
    expect(await c.closed).toBe(LIVE_CLOSE.badMessage);
  });

  it("sends resync when the bus reports a gap", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    await bus.simulateGap();
    expect(await c.next((m) => m["type"] === "resync")).toEqual({ type: "resync" });
  });
});

describe("revocation", () => {
  it("drops a site whose grant was revoked at the next re-check", async () => {
    const manager = session(tenantA, [{ role: "site_manager", siteId: SITE_A }]);
    const c = await connect(manager.headers, `tenant:${tenantA}`);
    await ready(c);
    c.send({ op: "subscribe", site: SITE_A });
    await subscribed(c, SITE_A);
    db.member(tenantA, manager.personId, "active", [{ role: "site_manager", siteId: SITE_B }]);
    expect(await c.next((m) => m["type"] === "revoked")).toEqual({ type: "revoked", site: SITE_A });
    await bus.publish(event(tenantA, SITE_A));
    await quiet();
    expect(c.messages.some((m) => (m as { type: string }).type === "test.ping")).toBe(false);
  });

  /** Holds the next tenant transaction, after its work, until `release`; resolves `held` when it waits. */
  function holdNextTx(): { held: Promise<void>; release: () => void; calls: () => number } {
    const tx = db.tx.bind(db);
    let calls = 0;
    let armed = true;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let markHeld!: () => void;
    const held = new Promise<void>((r) => (markHeld = r));
    db.tx = async <T>(
      ctx: { tenantId: string; personId?: string },
      fn: (q: Query) => Promise<T>,
    ): Promise<T> => {
      calls += 1;
      const result = await tx(ctx, fn);
      if (armed) {
        armed = false;
        markHeld();
        await gate;
      }
      return result;
    };
    return { held, release, calls: () => calls };
  }

  it("keeps a site subscribed while the re-check read older grants", async () => {
    const manager = session(tenantA, [{ role: "site_manager", siteId: SITE_A }]);
    const c = await connect(manager.headers, `tenant:${tenantA}`);
    await ready(c);
    c.send({ op: "subscribe", site: SITE_A });
    await subscribed(c, SITE_A);
    // The re-check's grant read (only site A) is held while site B is granted and subscribed.
    const hold = holdNextTx();
    await hold.held;
    db.member(tenantA, manager.personId, "active", [
      { role: "site_manager", siteId: SITE_A },
      { role: "site_manager", siteId: SITE_B },
    ]);
    c.send({ op: "subscribe", site: SITE_B });
    await subscribed(c, SITE_B);
    hold.release();
    await quiet(300);
    expect(c.messages.some((m) => (m as { type: string }).type === "revoked")).toBe(false);
    await bus.publish(event(tenantA, SITE_B));
    await c.next((m) => m["type"] === "test.ping" && m["siteId"] === SITE_B);
  });

  it("starts no re-check while the last one still runs", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    c.send({ op: "subscribe", site: SITE_A });
    await subscribed(c, SITE_A);
    const hold = holdNextTx();
    await hold.held;
    // Four re-check periods (100 ms each) pass while the first re-check waits.
    await quiet(400);
    expect(hold.calls()).toBe(1);
    hold.release();
  });

  it("closes with 4401 at the re-check when the session was deleted elsewhere", async () => {
    const s = session(tenantA);
    const c = await connect(s.headers, `tenant:${tenantA}`);
    await ready(c);
    db.sessions.clear();
    expect(await c.closed).toBe(LIVE_CLOSE.unauthenticated);
  });

  it("closes with 4401 at the re-check when the tenant is no longer active", async () => {
    const s = session(tenantA);
    const c = await connect(s.headers, `tenant:${tenantA}`);
    await ready(c);
    const t = db.tenants.get(tenantA);
    if (t) t.status = "suspended";
    expect(await c.closed).toBe(LIVE_CLOSE.unauthenticated);
  });

  it("closes the session's sockets with 4401 at once on logout", async () => {
    await withoutRecheck();
    const s = session(tenantA);
    const c = await connect(s.headers, `tenant:${tenantA}`);
    await ready(c);
    const started = Date.now();
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { ...s.headers, origin: TEST_ORIGIN },
    });
    expect(res.statusCode).toBe(200);
    expect(await c.closed).toBe(LIVE_CLOSE.unauthenticated);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("closes the session's sockets with 4401 at once when a REST request finds it ended", async () => {
    await withoutRecheck();
    const s = session(tenantA);
    const c = await connect(s.headers, `tenant:${tenantA}`);
    await ready(c);
    const t = db.tenants.get(tenantA);
    if (t) t.status = "suspended";
    const res = await app.inject({ method: "GET", url: "/v1/me", headers: s.headers });
    expect(res.statusCode).toBe(401);
    expect(await c.closed).toBe(LIVE_CLOSE.unauthenticated);
  });
});

describe("failures and bursts", () => {
  it("closes with 1011 when the database fails, and the server keeps serving", async () => {
    const s = session(tenantA);
    db.sessionGet = () => Promise.reject(new Error("database unavailable (test)"));
    const c = await connect(s.headers, `tenant:${tenantA}`);
    expect(await c.closed).toBe(LIVE_CLOSE.serverError);
    const health = await app.inject({ method: "GET", url: "/v1/health" });
    expect(health.statusCode).toBe(200);
  });

  it("adds no work for a burst of subscribes to one site, and does not close", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    txDelayMs = 200;
    for (let i = 0; i < 20; i += 1) c.send({ op: "subscribe", site: SITE_A });
    await subscribed(c, SITE_A);
    await quiet(300);
    expect(siteLookups).toBe(1);
    expect(c.ws.readyState).toBe(c.ws.OPEN);
  });

  it("closes with 4400 when more messages than the queue limit arrive during the checks", async () => {
    const s = session(tenantA);
    const slow = db.sessionGet;
    db.sessionGet = async (idHash) => {
      await new Promise((r) => setTimeout(r, 200));
      return slow(idHash);
    };
    const path = `/v1/live?context=${encodeURIComponent(`tenant:${tenantA}`)}`;
    let resolveClosed!: (code: number) => void;
    const closed = new Promise<number>((resolve) => (resolveClosed = resolve));
    await app.injectWS(
      path,
      { headers: { origin: TEST_ORIGIN, ...s.headers } },
      {
        onOpen: (socket) => {
          socket.on("close", (code: number) => resolveClosed(code));
          for (let i = 0; i < 12; i += 1)
            socket.send(JSON.stringify({ op: "subscribe", site: randomUUID() }));
        },
      },
    );
    expect(await closed).toBe(LIVE_CLOSE.badMessage);
  });

  it("closes with 1011 when a subscribe check fails, so the client reconnects and resubscribes", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    txFails = true;
    c.send({ op: "subscribe", site: SITE_A });
    expect(await c.closed).toBe(LIVE_CLOSE.serverError);
  });

  it("closes with 1011 when a re-check fails (fails closed)", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    c.send({ op: "subscribe", site: SITE_A });
    await subscribed(c, SITE_A);
    txFails = true;
    expect(await c.closed).toBe(LIVE_CLOSE.serverError);
  });

  it("answers an unsubscribe during the site's check with refused (cancelled), and never subscribes it", async () => {
    const c = await connect(session(tenantA).headers, `tenant:${tenantA}`);
    await ready(c);
    txDelayMs = 200;
    c.send({ op: "subscribe", site: SITE_A });
    await quiet(50);
    c.send({ op: "unsubscribe", site: SITE_A });
    expect(await c.next((m) => m["site"] === SITE_A)).toEqual({
      type: "refused",
      site: SITE_A,
      reason: "cancelled",
    });
    await bus.publish(event(tenantA, SITE_A));
    await quiet();
    expect(c.messages.some((m) => (m as { type: string }).type === "test.ping")).toBe(false);
  });
});

describe("races around the upgrade", () => {
  it(`keeps at most ${MAX_SOCKETS_PER_SESSION} sockets when more upgrade at once`, async () => {
    const s = session(tenantA);
    const clients = await Promise.all(
      Array.from({ length: MAX_SOCKETS_PER_SESSION + 2 }, () =>
        connect(s.headers, `tenant:${tenantA}`),
      ),
    );
    const outcomes = await Promise.all(
      clients.map((c) =>
        Promise.race([c.closed.then((code) => `closed ${code}`), ready(c).then(() => "ready")]),
      ),
    );
    expect(outcomes.filter((o) => o === "ready")).toHaveLength(MAX_SOCKETS_PER_SESSION);
    expect(outcomes.filter((o) => o === `closed ${LIVE_CLOSE.tooManySockets}`)).toHaveLength(2);
    for (const c of clients) c.ws.close();
  });

  it("refuses a socket whose session was ended by a logout during its checks", async () => {
    await withoutRecheck();
    const s = session(tenantA);
    const get = db.sessionGet;
    db.sessionGet = async (idHash) => {
      const row = await get(idHash);
      await new Promise((r) => setTimeout(r, 200));
      return row;
    };
    const pending = connect(s.headers, `tenant:${tenantA}`);
    await quiet(50);
    db.sessionGet = get;
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { ...s.headers, origin: TEST_ORIGIN },
    });
    expect(res.statusCode).toBe(200);
    const c = await pending;
    expect(await c.closed).toBe(LIVE_CLOSE.unauthenticated);
  });

  it("refuses a socket whose person was closed (suspended or removed) while its session was read", async () => {
    await withoutRecheck();
    const s = session(tenantA);
    const other = session(tenantA);
    const get = db.sessionGet;
    db.sessionGet = async (idHash) => {
      const row = await get(idHash);
      await new Promise((r) => setTimeout(r, 200));
      return row;
    };
    const pending = connect(s.headers, `tenant:${tenantA}`);
    const pendingOther = connect(other.headers, `tenant:${tenantA}`);
    await quiet(50);
    db.sessionGet = get;
    // As people.ts does after a suspension commits: the session row is still being read.
    app.live.closePerson(tenantA, s.personId);
    const c = await pending;
    expect(await c.closed).toBe(LIVE_CLOSE.unauthenticated);
    // Another person's socket in the same window opens.
    await ready(await pendingOther);
  });

  it("accepts a new session of a person closed earlier, while another upgrade is still pending", async () => {
    await withoutRecheck();
    const p = session(tenantA);
    const x = session(tenantA);
    const slowHash = hashSessionId(x.headers.cookie?.split("=")[1] ?? "");
    const get = db.sessionGet;
    db.sessionGet = async (idHash) => {
      const row = await get(idHash);
      if (idHash.equals(slowHash)) await new Promise((r) => setTimeout(r, 300));
      return row;
    };
    // x's upgrade keeps a reservation pending, so the hub keeps its record of the close.
    const pendingX = connect(x.headers, `tenant:${tenantA}`);
    await quiet(50);
    app.live.closePerson(tenantA, p.personId); // e.g. a suspension, then a reactivation
    const again = fakeTenantSession(db, {
      tenantId: tenantA,
      grants: [{ role: "tenant_admin", siteId: null }],
      personId: p.personId,
    });
    const c = await connect(again.headers, `tenant:${tenantA}`);
    await ready(c);
    await ready(await pendingX);
    db.sessionGet = get;
  });

  it("closes every socket of a session that a new upgrade finds ended", async () => {
    await withoutRecheck();
    const s = session(tenantA);
    const first = await connect(s.headers, `tenant:${tenantA}`);
    await ready(first);
    const cookie = s.headers.cookie?.split("=")[1] ?? "";
    const row = db.sessions.get(hashSessionId(cookie).toString("hex"));
    if (row) row.expiresAt = new Date(Date.now() - 1_000);
    const second = await connect(s.headers, `tenant:${tenantA}`);
    expect(await second.closed).toBe(LIVE_CLOSE.unauthenticated);
    expect(await first.closed).toBe(LIVE_CLOSE.unauthenticated);
  });
});
