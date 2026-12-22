// The job queue's database functions (F-20a P2; design
// docs/designs/F-20a-worker-runtime.md §§ 4–6; ADR-0050, ADR-0051). Producers
// run as api (humanagi_api → humanagi_tenant_rw); the consumer as the worker
// (humanagi_worker, and humanagi_worker_rw through @humanagi/db's tx, which
// sends the same prelude as production). Every job uses a queue name no worker
// handler registers (`dbtest.*`), so a worker running on the dev stack never
// claims them.
import { randomUUID } from "node:crypto";
import { createCoreDb, enqueue, isStaleLeaseError, type CoreDb } from "@humanagi/db";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db, type Query } from "../../src/db/index.js";
import {
  JOB_BOOKKEEPING,
  resetTenantTables,
  SEED,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";

let superuser: pg.Client;
let platform: pg.Client;
let workerLogin: pg.Client;
let api: Db;
let worker: CoreDb;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  workerLogin = await connect("humanagi_worker");
  api = createDb(dbConfig("humanagi_api"));
  worker = createCoreDb(dbConfig("humanagi_worker"), {
    tenantRole: "humanagi_worker_rw",
    applicationName: "jobs-test",
    max: 4,
  });
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, api);
});

afterAll(async () => {
  await worker.close();
  await api.close();
  await workerLogin.end();
  await platform.end();
  await superuser.end();
});

let queueCounter = 0;
/** A fresh queue name per test, outside every registered queue. */
const newQueue = (): string => `dbtest.q${Date.now().toString(36)}_${(queueCounter += 1)}`;
const requestId = (): string => `test-${randomUUID()}`;

interface Claimed {
  out_job_id: string;
  out_tenant_id: string;
  out_queue: string;
  out_attempt: number;
  out_lease_token: string;
  out_lease_until: Date;
  out_correlation_id: string;
}

const ENQUEUE = "SELECT app.job_enqueue($1, $2::jsonb, $3::jsonb) AS id";

/** Adds a job as api would, in tenant `tenantId`'s transaction. */
function add(
  tenantId: string,
  queue: string,
  data: Record<string, unknown> = {},
  opts: Record<string, unknown> = {},
): Promise<string> {
  return api.tx(
    { tenantId, requestId: requestId(), actor: { kind: "system" } },
    async (q) => {
      const rows = await q.query<{ id: string | null }>(ENQUEUE, [
        queue,
        JSON.stringify(data),
        JSON.stringify(opts),
      ]);
      return rows[0]?.id ?? "";
    },
    SEED,
  );
}

async function claim(queue: string): Promise<Claimed | undefined> {
  const r = await workerLogin.query<Claimed>("SELECT * FROM app.job_claim($1)", [[queue]]);
  return r.rows[0];
}

async function mustClaim(queue: string): Promise<Claimed> {
  const c = await claim(queue);
  if (!c) throw new Error(`nothing to claim in ${queue}`);
  return c;
}

/** A transaction as the worker, in the job's tenant. */
function asWorker<T>(tenantId: string, fn: (q: Query) => Promise<T>): Promise<T> {
  return worker.tx(
    { tenantId, requestId: requestId(), actor: { kind: "system" } },
    fn,
    JOB_BOOKKEEPING,
  );
}

interface SlotRow {
  state: string;
  attempts: number;
  dead_reason: string | null;
  run_after: Date;
  lease_token: string | null;
  correlation_id: string;
}

async function slot(id: string): Promise<SlotRow | undefined> {
  const r = await superuser.query<SlotRow>(
    "SELECT state, attempts, dead_reason, run_after, lease_token, correlation_id FROM app.job_slots WHERE id = $1",
    [id],
  );
  return r.rows[0];
}

/** Makes a queued job due now, as if its retry delay had passed. */
const dueNow = (id: string) =>
  superuser.query("UPDATE app.job_slots SET run_after = now() WHERE id = $1", [id]);
const lapse = (id: string) =>
  superuser.query(
    "UPDATE app.job_slots SET lease_until = now() - interval '1 second' WHERE id = $1",
    [id],
  );

describe("enqueue", () => {
  it("adds a job that rolls back with the producer's transaction (Goal 3)", async () => {
    const queue = newQueue();
    await expect(
      api.tx(
        { tenantId: seed.A.tenantId, requestId: requestId(), actor: { kind: "system" } },
        async (q) => {
          await q.query(ENQUEUE, [queue, "{}", "{}"]);
          throw new Error("producer failed");
        },
        SEED,
      ),
    ).rejects.toThrow("producer failed");
    const r = await superuser.query("SELECT 1 FROM app.job_slots WHERE queue = $1", [queue]);
    expect(r.rowCount).toBe(0);
  });

  it("enqueue() copies the request ID unchanged, any text up to 128 characters (P4)", async () => {
    const reqId = `req:${"x".repeat(90)}_with:colons.and_underscores`;
    const id = await api.tx(
      { tenantId: seed.A.tenantId, requestId: reqId, actor: { kind: "system" } },
      (q) => enqueue(q, "test.echo", { n: 1 }, { expireInSeconds: 1800 }),
      SEED,
    );
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await slot(id ?? ""))?.correlation_id).toBe(reqId);
    await superuser.query("DELETE FROM app.job_slots WHERE id = $1", [id]);
  });

  it("refuses a bad queue name, bad data and unknown or out-of-range options", async () => {
    const ctx = {
      tenantId: seed.A.tenantId,
      requestId: requestId(),
      actor: { kind: "system" },
    } as const;
    const cases: [string, string, string][] = [
      ["nodot", "{}", "{}"],
      ["Dbtest.a", "{}", "{}"],
      ["dbtest.a", "[]", "{}"],
      ["dbtest.a", "{}", '{"leaseSeconds": 60}'],
      ["dbtest.a", "{}", '{"expireInSeconds": 59}'],
      ["dbtest.a", "{}", '{"expireInSeconds": 1.5}'],
      ["dbtest.a", "{}", '{"uniqueKey": ""}'],
      ["dbtest.a", "{}", '{"uniqueKey": 7}'],
    ];
    for (const params of cases) {
      await expect(api.tx(ctx, (q) => q.query(ENQUEUE, params), SEED)).rejects.toMatchObject({
        code: "22023",
      });
    }
  });

  it("ignores a duplicate key while the first job is unfinished, per tenant (CUJ 7)", async () => {
    const queue = newQueue();
    const first = await add(seed.A.tenantId, queue, {}, { uniqueKey: "k" });
    expect(first).not.toBe("");
    expect(await add(seed.A.tenantId, queue, {}, { uniqueKey: "k" })).toBe("");
    expect(await add(seed.B.tenantId, queue, {}, { uniqueKey: "k" })).not.toBe("");
    const c = await mustClaim(queue);
    const sameTenant = c.out_tenant_id;
    expect(await add(sameTenant, queue, {}, { uniqueKey: "k" })).toBe(""); // still active
    await asWorker(sameTenant, (q) =>
      q.query("SELECT app.job_complete($1, $2)", [c.out_job_id, c.out_lease_token]),
    );
    expect(await add(sameTenant, queue, {}, { uniqueKey: "k" })).not.toBe("");
  });
});

describe("claim, payload and completion", () => {
  it("claims oldest first across tenants, with no payload, counting the attempt", async () => {
    const queue = newQueue();
    const b = await add(seed.B.tenantId, queue, { who: "B" });
    const a = await add(seed.A.tenantId, queue, { who: "A" });
    const first = await mustClaim(queue);
    expect(first.out_job_id).toBe(b);
    expect(first.out_tenant_id).toBe(seed.B.tenantId);
    expect(first.out_attempt).toBe(1);
    expect(first.out_lease_until.getTime()).toBeGreaterThan(Date.now() + 250_000);
    expect(Object.keys(first).sort()).toEqual([
      "out_attempt",
      "out_correlation_id",
      "out_job_id",
      "out_lease_token",
      "out_lease_until",
      "out_queue",
      "out_tenant_id",
    ]);
    expect((await mustClaim(queue)).out_job_id).toBe(a);
    expect(await claim(queue)).toBeUndefined();
  });

  it("gives the payload only with the token, in the job's own tenant", async () => {
    const queue = newQueue();
    await add(seed.A.tenantId, queue, { n: 7 });
    const c = await mustClaim(queue);
    const data = await asWorker(seed.A.tenantId, (q) =>
      q.query<{ d: unknown }>("SELECT app.job_payload($1, $2) AS d", [
        c.out_job_id,
        c.out_lease_token,
      ]),
    );
    expect(data[0]?.d).toEqual({ n: 7 });
    await expect(
      asWorker(seed.B.tenantId, (q) =>
        q.query("SELECT app.job_payload($1, $2)", [c.out_job_id, c.out_lease_token]),
      ),
    ).rejects.toSatisfy(isStaleLeaseError);
    await expect(
      asWorker(seed.A.tenantId, (q) =>
        q.query("SELECT app.job_payload($1, $2)", [c.out_job_id, randomUUID()]),
      ),
    ).rejects.toSatisfy(isStaleLeaseError);
  });

  it("refuses a stale holder's result transaction and rolls back what it wrote (CUJ 4, Goal 4)", async () => {
    const queue = newQueue();
    const id = await add(seed.A.tenantId, queue);
    const first = await mustClaim(queue);
    await lapse(id);
    const second = await mustClaim(queue);
    expect(second.out_attempt).toBe(2);

    // The stale holder writes (here: adds a follow-up job) before completing.
    const followUp = newQueue();
    await expect(
      asWorker(seed.A.tenantId, async (q) => {
        await q.query(ENQUEUE, [followUp, "{}", "{}"]);
        await q.query("SELECT app.job_complete($1, $2)", [id, first.out_lease_token]);
      }),
    ).rejects.toSatisfy(isStaleLeaseError);
    const leaked = await superuser.query("SELECT 1 FROM app.job_slots WHERE queue = $1", [
      followUp,
    ]);
    expect(leaked.rowCount).toBe(0);
    expect((await slot(id))?.state).toBe("active");

    await asWorker(seed.A.tenantId, async (q) => {
      await q.query("SELECT app.job_complete($1, $2)", [id, second.out_lease_token]);
      await q.query(ENQUEUE, [followUp, "{}", "{}"]);
    });
    expect(await slot(id)).toMatchObject({ state: "completed", lease_token: null });
    const kept = await superuser.query("SELECT 1 FROM app.job_slots WHERE queue = $1", [followUp]);
    expect(kept.rowCount).toBe(1);
    // Completing twice is refused.
    await expect(
      asWorker(seed.A.tenantId, (q) =>
        q.query("SELECT app.job_complete($1, $2)", [id, second.out_lease_token]),
      ),
    ).rejects.toSatisfy(isStaleLeaseError);
  });

  it("extends the lease and refuses a stale extend", async () => {
    const queue = newQueue();
    const id = await add(seed.A.tenantId, queue);
    const c = await mustClaim(queue);
    const rows = await asWorker(seed.A.tenantId, (q) =>
      q.query<{ until: Date }>("SELECT app.job_extend($1, $2) AS until", [id, c.out_lease_token]),
    );
    expect(rows[0]?.until.getTime()).toBeGreaterThan(Date.now() + 250_000);
    await expect(
      asWorker(seed.A.tenantId, (q) =>
        q.query("SELECT app.job_extend($1, $2)", [id, randomUUID()]),
      ),
    ).rejects.toSatisfy(isStaleLeaseError);
  });
});

describe("failure, retries, release and the dead state", () => {
  it("retries after 30, 60 and 120 s (±20 %), then is dead after 4 attempts (CUJ 2, Goal 5)", async () => {
    const queue = newQueue();
    const id = await add(seed.A.tenantId, queue);
    const bounds: [number, number][] = [
      [24, 36],
      [48, 72],
      [96, 144],
    ];
    for (const [lo, hi] of bounds) {
      const c = await mustClaim(queue);
      const before = Date.now();
      await asWorker(seed.A.tenantId, (q) =>
        q.query("SELECT app.job_fail($1, $2, 'boom', false)", [id, c.out_lease_token]),
      );
      const s = await slot(id);
      expect(s?.state).toBe("queued");
      const delay = ((s?.run_after.getTime() ?? 0) - before) / 1000;
      expect(delay).toBeGreaterThan(lo - 2);
      expect(delay).toBeLessThan(hi + 2);
      expect(await claim(queue)).toBeUndefined(); // not due yet
      await dueNow(id);
    }
    const last = await mustClaim(queue);
    expect(last.out_attempt).toBe(4);
    await asWorker(seed.A.tenantId, (q) =>
      q.query("SELECT app.job_fail($1, $2, $3, false)", [
        id,
        last.out_lease_token,
        "x".repeat(3000),
      ]),
    );
    expect(await slot(id)).toMatchObject({ state: "dead", attempts: 4, dead_reason: "failed" });
    const err = await asWorkerOwnerRead(seed.A.tenantId, id);
    expect(err).toHaveLength(2000);
  });

  it("a permanent failure is dead after one attempt (CUJ 3)", async () => {
    const queue = newQueue();
    const id = await add(seed.A.tenantId, queue);
    const c = await mustClaim(queue);
    await asWorker(seed.A.tenantId, (q) =>
      q.query("SELECT app.job_fail($1, $2, 'bad_payload', true)", [id, c.out_lease_token]),
    );
    expect(await slot(id)).toMatchObject({ state: "dead", attempts: 1, dead_reason: "permanent" });
  });

  it("a stale fail or release changes nothing", async () => {
    const queue = newQueue();
    const id = await add(seed.A.tenantId, queue);
    await mustClaim(queue);
    await asWorker(seed.A.tenantId, async (q) => {
      await q.query("SELECT app.job_fail($1, $2, 'x', true)", [id, randomUUID()]);
      await q.query("SELECT app.job_release($1, $2)", [id, randomUUID()]);
    });
    expect(await slot(id)).toMatchObject({ state: "active", attempts: 1 });
  });

  it("release puts the job back and refunds the attempt (Goal 6)", async () => {
    const queue = newQueue();
    const id = await add(seed.A.tenantId, queue);
    const c = await mustClaim(queue);
    await asWorker(seed.A.tenantId, (q) =>
      q.query("SELECT app.job_release($1, $2)", [id, c.out_lease_token]),
    );
    expect(await slot(id)).toMatchObject({ state: "queued", attempts: 0, lease_token: null });
    expect((await mustClaim(queue)).out_attempt).toBe(1);
  });

  it("a lapsed lease with attempts left is claimable again", async () => {
    const queue = newQueue();
    const id = await add(seed.A.tenantId, queue);
    await mustClaim(queue);
    expect(await claim(queue)).toBeUndefined();
    await lapse(id);
    expect((await mustClaim(queue)).out_attempt).toBe(2);
  });

  it("a job past its deadline is never claimed", async () => {
    const queue = newQueue();
    const id = await add(seed.A.tenantId, queue, {}, { expireInSeconds: 60 });
    await superuser.query(
      "UPDATE app.job_slots SET expires_at = now() - interval '1 second' WHERE id = $1",
      [id],
    );
    expect(await claim(queue)).toBeUndefined();
  });

  it("job_state answers for the current tenant only", async () => {
    const queue = newQueue();
    const id = await add(seed.A.tenantId, queue);
    const own = await asWorker(seed.A.tenantId, (q) =>
      q.query<{ out_state: string }>("SELECT * FROM app.job_state($1)", [id]),
    );
    expect(own.map((r) => r.out_state)).toEqual(["queued"]);
    const other = await asWorker(seed.B.tenantId, (q) =>
      q.query("SELECT * FROM app.job_state($1)", [id]),
    );
    expect(other).toHaveLength(0);
    const viaApi = await api.tx(
      { tenantId: seed.A.tenantId, requestId: requestId(), actor: { kind: "system" } },
      (q) => q.query<{ out_state: string }>("SELECT * FROM app.job_state($1)", [id]),
    );
    expect(viaApi.map((r) => r.out_state)).toEqual(["queued"]);
  });
});

/** Reads a job's last error as the owner role in the job's tenant (the tests' view of app.jobs). */
async function asWorkerOwnerRead(tenantId: string, id: string): Promise<string | null> {
  await superuser.query("BEGIN; SET LOCAL ROLE humanagi_owner");
  try {
    await superuser.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const r = await superuser.query<{ last_error: string | null }>(
      "SELECT last_error FROM app.jobs WHERE id = $1",
      [id],
    );
    return r.rows[0]?.last_error ?? null;
  } finally {
    await superuser.query("ROLLBACK");
  }
}

interface CleanupOut {
  skipped?: boolean;
  expired?: { job_id: string; tenant_id: string; queue: string; correlation_id: string }[];
  lease_lapsed?: { job_id: string }[];
  deleted?: number;
}

/** Runs the cleanup function, retrying briefly if the stack's worker holds its lock. */
async function cleanup(): Promise<CleanupOut> {
  for (let i = 0; i < 20; i += 1) {
    const r = await workerLogin.query<{ out: CleanupOut }>("SELECT app.job_cleanup() AS out");
    const out = r.rows[0]?.out ?? {};
    if (out.skipped !== true) return out;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("job_cleanup stayed locked");
}

describe("cleanup and stats (loops)", () => {
  it("marks expired and lapsed jobs dead, deletes old completed ones, keeps dead ones", async () => {
    const queue = newQueue();
    const expiredQueued = await add(seed.A.tenantId, queue);
    const lapsedNoAttempts = await add(seed.A.tenantId, queue);
    const oldCompleted = await add(seed.B.tenantId, queue);
    const oldDead = await add(seed.B.tenantId, queue);
    await superuser.query(
      `UPDATE app.job_slots SET state = 'active', attempts = 4, lease_token = gen_random_uuid(),
         lease_until = now() - interval '1 second' WHERE id = $1`,
      [lapsedNoAttempts],
    );
    await superuser.query(
      "UPDATE app.job_slots SET state = 'completed', finished_at = now() - interval '8 days' WHERE id = $1",
      [oldCompleted],
    );
    await superuser.query(
      `UPDATE app.job_slots SET state = 'dead', dead_reason = 'failed',
         finished_at = now() - interval '30 days' WHERE id = $1`,
      [oldDead],
    );
    await superuser.query(
      "UPDATE app.job_slots SET expires_at = now() - interval '1 second' WHERE id = $1",
      [expiredQueued],
    );
    const out = await cleanup();
    // Another cleanup (the stack's worker) may have run first; the slots show the outcome.
    expect(await slot(expiredQueued)).toMatchObject({ state: "dead", dead_reason: "expired" });
    expect(await slot(lapsedNoAttempts)).toMatchObject({
      state: "dead",
      dead_reason: "lease_lapsed",
    });
    expect(await slot(oldCompleted)).toBeUndefined();
    expect(await slot(oldDead)).toMatchObject({ state: "dead" });
    // The payload went with the deleted slot: the cascade runs without a tenant.
    const left = await superuser.query("SELECT count(*)::int AS n FROM app.jobs WHERE id = $1", [
      oldCompleted,
    ]);
    expect(left.rows[0]).toEqual({ n: 0 });
    const entry = (out.expired ?? []).find((e) => e.job_id === expiredQueued);
    if (entry) {
      expect(entry).toMatchObject({ tenant_id: seed.A.tenantId, queue });
      expect(Object.keys(entry).sort()).toEqual(["correlation_id", "job_id", "queue", "tenant_id"]);
    }
  });

  it("returns skipped at once while another session holds the loop's lock (CUJ 8, Goal 7)", async () => {
    const holder = await connect("postgres");
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('humanagi.jobs.cleanup', 0)), pg_advisory_xact_lock(hashtextextended('humanagi.jobs.stats', 0))",
      );
      const r = await workerLogin.query<{ out: unknown }>("SELECT app.job_cleanup() AS out");
      expect(r.rows[0]?.out).toEqual({ skipped: true });
      const s = await workerLogin.query("SELECT * FROM app.job_stats()");
      expect(s.rowCount).toBe(0);
      await holder.query("ROLLBACK");
    } finally {
      await holder.end();
    }
  });

  it("job_stats counts by state per queue, with the oldest due age", async () => {
    const queue = newQueue();
    const waiting = await add(seed.A.tenantId, queue);
    const done = await add(seed.B.tenantId, queue);
    await superuser.query(
      "UPDATE app.job_slots SET run_after = now() - interval '90 seconds' WHERE id = $1",
      [waiting],
    );
    await superuser.query(
      "UPDATE app.job_slots SET state = 'completed', finished_at = now() WHERE id = $1",
      [done],
    );
    let row:
      | {
          out_queued: string;
          out_active: string;
          out_completed_60s: string;
          out_oldest_due_s: number;
        }
      | undefined;
    for (let i = 0; i < 20 && !row; i += 1) {
      const r = await workerLogin.query<NonNullable<typeof row>>(
        "SELECT * FROM app.job_stats() WHERE out_queue = $1",
        [queue],
      );
      row = r.rows[0];
      if (!row) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(Number(row?.out_queued)).toBe(1);
    expect(Number(row?.out_active)).toBe(0);
    expect(Number(row?.out_completed_60s)).toBe(1);
    expect(row?.out_oldest_due_s).toBeGreaterThan(85);
  });
});

describe("tenancy of the job tables (P7)", () => {
  it("as api, both tables are refused outright", async () => {
    const apiClient = await connect("humanagi_api");
    try {
      await expectSqlState(apiClient.query("SELECT * FROM app.job_slots"), "42501");
      await expectSqlState(apiClient.query("SELECT * FROM app.jobs"), "42501");
      await apiClient.query("BEGIN; SET LOCAL ROLE humanagi_tenant_rw");
      await apiClient.query("SELECT set_config('app.tenant_id', $1, true)", [seed.A.tenantId]);
      await expectSqlState(apiClient.query("SELECT * FROM app.job_slots"), "42501");
      await apiClient.query("ROLLBACK; BEGIN; SET LOCAL ROLE humanagi_tenant_rw");
      await apiClient.query("SELECT set_config('app.tenant_id', $1, true)", [seed.A.tenantId]);
      await expectSqlState(apiClient.query("SELECT * FROM app.jobs"), "42501");
      await apiClient.query("ROLLBACK");
    } finally {
      await apiClient.end();
    }
  });

  it("as the worker, job_slots is refused for both roles, and jobs needs a tenant", async () => {
    await expectSqlState(workerLogin.query("SELECT * FROM app.job_slots"), "42501");
    await expectSqlState(workerLogin.query("SELECT * FROM app.jobs"), "42501");
    await workerLogin.query("BEGIN; SET LOCAL ROLE humanagi_worker_rw");
    try {
      await expectSqlState(workerLogin.query("SELECT * FROM app.job_slots"), "42501");
    } finally {
      await workerLogin.query("ROLLBACK");
    }
  });

  it("payload rows are row-level secured: in tenant B, A's row is invisible", async () => {
    const queue = newQueue();
    const id = await add(seed.A.tenantId, queue, { secret: "A" });
    await superuser.query("BEGIN; SET LOCAL ROLE humanagi_owner");
    try {
      await superuser.query("SELECT set_config('app.tenant_id', $1, true)", [seed.B.tenantId]);
      expect((await superuser.query("SELECT 1 FROM app.jobs WHERE id = $1", [id])).rowCount).toBe(
        0,
      );
      await superuser.query("SELECT set_config('app.tenant_id', $1, true)", [seed.A.tenantId]);
      expect((await superuser.query("SELECT 1 FROM app.jobs WHERE id = $1", [id])).rowCount).toBe(
        1,
      );
    } finally {
      await superuser.query("ROLLBACK");
    }
  });
});

describe("app.audit_head_seq (the worker's audit check, P11)", () => {
  it("rises when a transaction appends to the chain, also from a subtransaction", async () => {
    const [before, after] = await worker.tx(
      { tenantId: seed.A.tenantId, requestId: requestId(), actor: { kind: "system" } },
      async (q) => {
        const b = await q.query<{ s: string }>("SELECT app.audit_head_seq() AS s");
        await q.query(`DO $$ BEGIN
            BEGIN
              PERFORM app.audit_append('test.job.done', 'done', NULL, 'tenant', NULL, NULL, '{}'::jsonb);
            EXCEPTION WHEN unique_violation THEN NULL;
            END;
          END $$`);
        const a = await q.query<{ s: string }>("SELECT app.audit_head_seq() AS s");
        return [BigInt(b[0]?.s ?? "0"), BigInt(a[0]?.s ?? "0")];
      },
      JOB_BOOKKEEPING, // the append above is what the worker's audit check looks for
    );
    expect(after).toBe(before + 1n);
  });
});
