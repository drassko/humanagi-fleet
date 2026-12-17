// The tenant entry point's audit write path (F-05, plan item 13): appends after
// the handler and before COMMIT, rollback on failure, actors, AuditRef, the
// commit check (no change without an entry) and the statement guard.
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import { withTestActions, type AuditAction } from "../../src/audit/actions.js";
import { runVerifier } from "../../src/audit/verify.js";
import {
  createDb,
  type AuditRef,
  type Db,
  type Query,
  type TenantContext,
} from "../../src/db/index.js";
import {
  AuditMissing,
  AuditWriteFailed,
  isRetryableDbError,
  TransactionControlRefused,
} from "../../src/db/errors.js";
import {
  newRequestId,
  resetTenantTables,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";
import { Type } from "typebox";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"));
});

afterAll(async () => {
  await db.close();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
});

const ctxA = (overrides: Partial<TenantContext> = {}): TenantContext => ({
  tenantId: seed.A.tenantId,
  requestId: newRequestId(),
  actor: { kind: "system" },
  ...overrides,
});

const OPENED = { action: "audit.chain.opened", target: { kind: "tenant" } } as const;

// Test-only actions (plan item 3): an outside effect with requested/succeeded/failed.
const OUTSIDE = "test.outside.called" as AuditAction;
const TEST_ACTIONS = {
  "test.outside.called": {
    targetKind: "test_item",
    stages: ["requested", "succeeded", "failed"] as const,
    details: Type.Object({}),
  },
};

async function rowsOfA(): Promise<{ seq: string; actor_kind: string; actor_id: string | null }[]> {
  const result = await superuser.query<{
    seq: string;
    actor_kind: string;
    actor_id: string | null;
  }>(
    "SELECT seq::text AS seq, actor_kind, actor_id FROM app.audit_events WHERE tenant_id = $1 ORDER BY seq",
    [seed.A.tenantId],
  );
  return result.rows;
}

const siteCountA = async () =>
  (
    await superuser.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.sites WHERE tenant_id = $1",
      [seed.A.tenantId],
    )
  ).rows[0]?.n;

const addSite = (q: Query) =>
  q.query("INSERT INTO app.sites (tenant_id, name, timezone) VALUES ($1, $2, 'UTC')", [
    seed.A.tenantId,
    `Site ${newRequestId()}`,
  ]);

describe("appends", () => {
  it("are written after the handler and before COMMIT, in order, with consecutive sequence numbers", async () => {
    let during: number | undefined;
    let refs: AuditRef[] = [];
    await db.tx(ctxA(), async (q) => {
      refs = [q.audit(OPENED), q.audit(OPENED)];
      const rows = await q.query<{ n: number }>("SELECT count(*)::int AS n FROM app.audit_events");
      during = rows[0]?.n;
    });
    expect(during).toBe(1); // only row 1; the queued entries come after the handler
    expect(refs.map((r) => r.seq)).toEqual([2n, 3n]);
    expect((await rowsOfA()).map((r) => r.seq)).toEqual(["1", "2", "3"]);
  });

  it("an error in the handler leaves no row, and its AuditRef throws", async () => {
    let ref: AuditRef | undefined;
    await expect(
      db.tx(ctxA(), (q) => {
        ref = q.audit(OPENED);
        throw new Error("handler failed");
      }),
    ).rejects.toThrow("handler failed");
    expect((await rowsOfA()).length).toBe(1);
    expect(() => ref?.seq).toThrow("rolled back");
  });

  it("a failed append rolls back the handler's work", async () => {
    const before = await siteCountA();
    await withTestActions(TEST_ACTIONS, async () => {
      const err = await db
        .tx(ctxA(), async (q) => {
          await addSite(q);
          q.audit({
            action: OUTSIDE,
            stage: "succeeded",
            correlatesSeq: 999n,
            target: { kind: "test_item" },
          });
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AuditWriteFailed);
      expect(((err as Error).cause as { hint?: string }).hint).toBe("humanagi:audit-correlates");
    });
    expect(await siteCountA()).toBe(before);
  });

  it("an actor setting cleared inside the handler fails the append (audit-actor)", async () => {
    const err = await db
      .tx(ctxA(), async (q) => {
        await q.query("SELECT set_config('app.actor_kind', '', true)");
        q.audit(OPENED);
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuditWriteFailed);
    expect(((err as Error).cause as { hint?: string }).hint).toBe("humanagi:audit-actor");
  });

  it("a head lock held by another transaction gives AuditWriteFailed with a retryable cause", async () => {
    const holder = await connect("postgres");
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM app.audit_heads WHERE tenant_id = $1 FOR UPDATE", [
        seed.A.tenantId,
      ]);
      const err = await db
        .tx(ctxA(), (q) => {
          q.audit(OPENED);
          return Promise.resolve();
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AuditWriteFailed);
      expect(isRetryableDbError((err as Error).cause)).toBe(true);
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
  });

  it("records the actor: a person from personId, or the system", async () => {
    await db.tx(ctxA({ actor: { kind: "person" }, personId: seed.persons.p1 }), (q) => {
      q.audit(OPENED);
      return Promise.resolve();
    });
    await db.tx(ctxA(), (q) => {
      q.audit(OPENED);
      return Promise.resolve();
    });
    const rows = await rowsOfA();
    expect(rows.slice(1).map((r) => [r.actor_kind, r.actor_id])).toEqual([
      ["person", seed.persons.p1],
      ["system", null],
    ]);
  });

  it("records a robot actor as actor_kind 'robot' with the robot's ID (F-07)", async () => {
    const robotId = "0b000000-0000-4000-8000-0000000000a7";
    await db.tx(ctxA({ actor: { kind: "robot", robotId } }), (q) => {
      q.audit(OPENED);
      return Promise.resolve();
    });
    const rows = await rowsOfA();
    expect(rows.slice(1).map((r) => [r.actor_kind, r.actor_id])).toEqual([["robot", robotId]]);
  });

  it("refuses a person actor without personId before any query", async () => {
    await expect(
      db.tx(ctxA({ actor: { kind: "person" } }), () => Promise.resolve()),
    ).rejects.toThrow("person actor without personId");
  });

  it("AuditRef.seq throws inside the handler", async () => {
    await db.tx(ctxA(), (q) => {
      const ref = q.audit(OPENED);
      expect(() => ref.seq).toThrow("before its transaction committed");
      return Promise.resolve();
    });
  });
});

// F-08 build phase 3: the robot's answers and the expiry sweep, as outcome
// stages correlated to the command's requested row, verify with the chain.
describe("command outcome stages (F-08)", () => {
  it("writes accepted, rejected, completed and expired as robot or system, and the chain verifies", async () => {
    const robotId = seed.A.robotId;
    const outcomes = [
      { stage: "accepted", actor: { kind: "robot", robotId } },
      {
        stage: "rejected",
        actor: { kind: "robot", robotId },
        reject_reason: "not_allowed_in_state",
      },
      { stage: "completed", actor: { kind: "robot", robotId }, mission_result: "done" },
      { stage: "expired", actor: { kind: "system" } },
    ] as const;
    for (const o of outcomes) {
      const commandId = randomUUID();
      const details = { command_id: commandId, verb: "pause", ttl_ms: 10_000 };
      let requested: AuditRef | undefined;
      await db.tx(ctxA({ actor: { kind: "person" }, personId: seed.persons.p1 }), (q) => {
        requested = q.audit({
          action: "robots.command.issued",
          stage: "requested",
          target: { kind: "robot", id: robotId },
          details,
        });
        return Promise.resolve();
      });
      const seq = requested?.seq;
      if (seq === undefined) throw new Error("no requested row");
      await db.tx(ctxA({ actor: o.actor }), (q) => {
        q.audit({
          action: "robots.command.issued",
          stage: o.stage,
          correlatesSeq: seq,
          target: { kind: "robot", id: robotId },
          details: {
            ...details,
            ...("reject_reason" in o ? { reject_reason: o.reject_reason } : {}),
            ...("mission_result" in o ? { mission_result: o.mission_result } : {}),
          },
        });
        return Promise.resolve();
      });
    }
    const r = await superuser.query<{ stage: string; actor_kind: string; correlated: boolean }>(
      `SELECT stage, actor_kind, correlates_seq IS NOT NULL AS correlated FROM app.audit_events
       WHERE tenant_id = $1 AND action = 'robots.command.issued' AND stage <> 'requested' ORDER BY seq`,
      [seed.A.tenantId],
    );
    expect(r.rows).toEqual([
      { stage: "accepted", actor_kind: "robot", correlated: true },
      { stage: "rejected", actor_kind: "robot", correlated: true },
      { stage: "completed", actor_kind: "robot", correlated: true },
      { stage: "expired", actor_kind: "system", correlated: true },
    ]);
    const code = await runVerifier({
      db,
      logger: createLogger("verify", new Writable({ write: (_c, _e, cb) => cb() })),
      lockKey: `test-${randomUUID()}`,
      out: () => undefined,
      pollMs: 10,
      maxWaitMs: 100,
    });
    expect(code).toBe(0);
  });

  it("refuses an outcome stage without the requested row it answers", async () => {
    await expect(
      db.tx(ctxA({ actor: { kind: "system" } }), (q) => {
        q.audit({
          action: "robots.command.issued",
          stage: "expired",
          target: { kind: "robot", id: seed.A.robotId },
          details: { command_id: randomUUID(), verb: "pause", ttl_ms: 10_000 },
        });
        return Promise.resolve();
      }),
    ).rejects.toThrow();
  });
});

describe("the commit check", () => {
  it("rolls back a change with nothing queued (AuditMissing)", async () => {
    const before = await siteCountA();
    await expect(db.tx(ctxA(), (q) => addSite(q))).rejects.toBeInstanceOf(AuditMissing);
    expect(await siteCountA()).toBe(before);
  });

  it("counts a row lock as a change", async () => {
    await expect(
      db.tx(ctxA(), (q) => q.query("SELECT id FROM app.sites FOR UPDATE")),
    ).rejects.toBeInstanceOf(AuditMissing);
  });

  it("commits a read-only transaction", async () => {
    const rows = await db.tx(ctxA(), (q) => q.query("SELECT id FROM app.sites"));
    expect(rows.length).toBe(2);
  });

  it("commits a change with auditExempt and a reason", async () => {
    const before = await siteCountA();
    await db.tx(ctxA(), (q) => addSite(q), { auditExempt: "test fixture seed" });
    expect(await siteCountA()).toBe((before ?? 0) + 1);
  });

  it("refuses an empty auditExempt reason", async () => {
    await expect(db.tx(ctxA(), () => Promise.resolve(), { auditExempt: " " })).rejects.toThrow(
      "auditExempt needs a reason",
    );
  });
});

describe("the statement guard", () => {
  it.each(["COMMIT", "end", "  /* note */ Rollback", "-- c\nSAVEPOINT s", "(begin)"])(
    "refuses %j, and the handler's earlier writes are not kept",
    async (sql) => {
      const before = await siteCountA();
      await expect(
        db.tx(ctxA(), async (q) => {
          await addSite(q);
          await q.query(sql);
          q.audit(OPENED);
        }),
      ).rejects.toBeInstanceOf(TransactionControlRefused);
      expect(await siteCountA()).toBe(before);
    },
  );

  it("refuses two statements in one call (the extended protocol)", async () => {
    const before = await siteCountA();
    await expectSqlState(
      db.tx(ctxA(), async (q) => {
        await addSite(q);
        await q.query("SELECT 1; COMMIT");
        q.audit(OPENED);
      }),
      "42601",
    );
    expect(await siteCountA()).toBe(before);
  });

  it("a connection terminated before COMMIT gives a retryable error", async () => {
    const err = await db
      .tx(ctxA(), async (q) => {
        const rows = await q.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await superuser.query("SELECT pg_terminate_backend($1)", [rows[0]?.pid]);
        await q.query("SELECT 1");
      })
      .catch((e: unknown) => e);
    expect(isRetryableDbError(err)).toBe(true);
  });
});

describe("afterCommit (F-09)", () => {
  it("runs callbacks after the commit, in order", async () => {
    const calls: string[] = [];
    await db.tx(ctxA(), async (q) => {
      q.afterCommit(() => calls.push("first"));
      q.afterCommit(() => calls.push("second"));
      await q.query("SELECT 1");
      expect(calls).toEqual([]);
    });
    expect(calls).toEqual(["first", "second"]);
  });

  it("drops callbacks when the transaction rolls back", async () => {
    const calls: string[] = [];
    await expect(
      db.tx(ctxA(), async (q) => {
        q.afterCommit(() => calls.push("never"));
        await q.query("SELECT 1");
        throw new Error("roll back (test)");
      }),
    ).rejects.toThrow("roll back (test)");
    expect(calls).toEqual([]);
  });

  it("reports a throwing callback without failing the committed change or its connection", async () => {
    const reported: unknown[] = [];
    const one = createDb(dbConfig("humanagi_api"), {
      max: 1,
      onAfterCommitError: (e) => reported.push(e),
    });
    try {
      const before = await siteCountA();
      const value = await one.tx(ctxA(), async (q) => {
        await addSite(q);
        q.audit(OPENED);
        q.afterCommit(() => {
          throw new Error("callback failed (test)");
        });
        return "committed";
      });
      expect(value).toBe("committed");
      expect(await siteCountA()).toBe((before ?? 0) + 1);
      expect(reported).toHaveLength(1);
      // The pool's only connection is still usable.
      await expect(one.tx(ctxA(), (q) => q.query("SELECT 1 AS one"))).resolves.toEqual([
        { one: 1 },
      ]);
    } finally {
      await one.close();
    }
  });
});
