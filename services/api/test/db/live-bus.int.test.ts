// The LISTEN/NOTIFY live bus against PostgreSQL (F-09): the shared contract
// (the same suite the in-memory bus passes), plus the tenant check at publish.
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { liveBusContract } from "@humanagi/shared/live/contract";
import type { LiveEvent } from "@humanagi/shared/live";
import { createDb, type Db, type TenantContext } from "../../src/db/index.js";
import { LiveTenantMismatch, PgLiveBus } from "../../src/db/live-pg.js";
import {
  newRequestId,
  resetTenantTables,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "./support/connections.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"));
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
});

afterAll(async () => {
  await db.close();
  await platform.end();
  await superuser.end();
});

const ctx = (tenantId: string): TenantContext => ({
  tenantId,
  requestId: newRequestId(),
  actor: { kind: "system" },
});

liveBusContract("PostgreSQL LISTEN/NOTIFY", async () => {
  const bus = new PgLiveBus(dbConfig("humanagi_api"));
  await bus.start();
  return {
    bus,
    tenantId: seed.A.tenantId,
    inTx: async (fn, rollback = false) => {
      const abort = new Error("roll back (test)");
      try {
        await db.tx(ctx(seed.A.tenantId), async (q) => {
          await fn(q);
          if (rollback) throw abort;
        });
      } catch (err) {
        if (err !== abort) throw err;
      }
    },
    simulateGap: async () => {
      // As a dropped connection: the server ends the listener's backend.
      await superuser.query("SELECT pg_terminate_backend($1)", [bus.listenerPid()]);
    },
    close: () => bus.close(),
  };
});

describe("PgLiveBus: the tenant check at publish", () => {
  let bus: PgLiveBus;
  beforeEach(async () => {
    bus = new PgLiveBus(dbConfig("humanagi_api"));
    await bus.start();
    return () => bus.close();
  });

  const event = (tenantId: string): LiveEvent => ({
    v: 1,
    type: "test.ping",
    tenantId,
    siteId: "5a1e0000-0000-4000-8000-000000000001",
    at: new Date().toISOString(),
  });

  it("refuses an event of another tenant inside a tenant transaction, and delivers nothing", async () => {
    const got: LiveEvent[] = [];
    bus.subscribe(
      (e) => got.push(e),
      () => undefined,
    );
    const err = await db
      .tx(ctx(seed.A.tenantId), (q) => bus.publish(event(seed.B.tenantId), q))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LiveTenantMismatch);
    await new Promise((r) => setTimeout(r, 300));
    expect(got).toEqual([]);
  });

  it("delivers an event of the transaction's own tenant once it commits", async () => {
    const got: LiveEvent[] = [];
    bus.subscribe(
      (e) => got.push(e),
      () => undefined,
    );
    await db.tx(ctx(seed.A.tenantId), (q) => bus.publish(event(seed.A.tenantId), q));
    const end = Date.now() + 3_000;
    while (got.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    expect(got).toHaveLength(1);
    expect(got[0]?.tenantId).toBe(seed.A.tenantId);
  });
});

describe("PgLiveBus: lost connections", () => {
  const event = (): LiveEvent => ({
    v: 1,
    type: "test.ping",
    tenantId: seed.A.tenantId,
    siteId: "5a1e0000-0000-4000-8000-000000000002",
    at: new Date().toISOString(),
  });

  it("start() resolves when the first connection fails, and keeps retrying", async () => {
    const warnings: string[] = [];
    // A wrong password: every attempt fails, so only the retries are seen.
    const bus = new PgLiveBus(
      { ...dbConfig("humanagi_api"), password: "wrong-password-for-the-test" },
      { onWarning: (message) => warnings.push(message) },
    );
    try {
      await expect(bus.start()).resolves.toBeUndefined();
      expect(warnings).toContain("live event listener could not connect; retrying");
      // The first retry runs after the minimum backoff (1 s).
      const end = Date.now() + 4_000;
      while (!warnings.includes("live event listener could not reconnect") && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(warnings).toContain("live event listener could not reconnect");
    } finally {
      await bus.close();
    }
  });

  it("ends a connection whose LISTEN failed, and retries", async () => {
    // A real connection whose first LISTEN fails: only the query is replaced, once.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- applied below with its own receiver
    const query = pg.Client.prototype.query as (this: pg.Client, ...a: unknown[]) => unknown;
    let failedPid: number | undefined;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
      this: pg.Client & { processID?: number },
      ...args: unknown[]
    ) {
      if (failedPid === undefined && typeof args[0] === "string" && args[0].startsWith("LISTEN")) {
        failedPid = this.processID;
        return Promise.reject(new Error("LISTEN failed (test)"));
      }
      return query.apply(this, args);
    });
    const warnings: string[] = [];
    const bus = new PgLiveBus(dbConfig("humanagi_api"), {
      onWarning: (message) => warnings.push(message),
    });
    try {
      await bus.start();
      expect(failedPid).toBeTypeOf("number");
      expect(warnings).toContain("live event listener could not connect; retrying");
      // The retry (after 1 s) connects a new listener.
      const end = Date.now() + 4_000;
      while (bus.listenerPid() === undefined && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(bus.listenerPid()).toBeTypeOf("number");
      expect(bus.listenerPid()).not.toBe(failedPid);
      // The failed connection was ended, not left open.
      const left = await superuser.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [
        failedPid,
      ]);
      expect(left.rowCount).toBe(0);
    } finally {
      spy.mockRestore();
      await bus.close();
    }
  });

  it("opens a new publisher connection after the old one is lost", async () => {
    const bus = new PgLiveBus(dbConfig("humanagi_api"));
    await bus.start();
    try {
      const got: LiveEvent[] = [];
      bus.subscribe(
        (e) => got.push(e),
        () => undefined,
      );
      await bus.publish(event());
      const first = bus.publisherPid();
      expect(first).toBeTypeOf("number");
      await superuser.query("SELECT pg_terminate_backend($1)", [first]);

      // The publish that meets the dead connection may fail; the next one reconnects.
      let delivered = false;
      for (let attempt = 0; attempt < 3 && !delivered; attempt += 1) {
        delivered = await bus.publish(event()).then(
          () => true,
          () => false,
        );
      }
      expect(delivered).toBe(true);
      expect(bus.publisherPid()).not.toBe(first);
      const end = Date.now() + 3_000;
      while (got.length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
      expect(got).toHaveLength(2);
    } finally {
      await bus.close();
    }
  });
});
