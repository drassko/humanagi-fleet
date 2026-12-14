// The outside-effects rule (F-05, plan item 20): a requested row before the
// call, an outcome row after it, retries, and never a "not done" for a call
// that happened. A wrapper around db.tx makes chosen attempts fail.
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type pg from "pg";
import { Type } from "typebox";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTestActions, type AuditAction } from "../../src/audit/actions.js";
import { runOutsideEffect } from "../../src/audit/outside-effect.js";
import { createDb, type Db, type Query, type TenantContext } from "../../src/db/index.js";
import { AuditWriteFailed, CommitOutcomeUnknown } from "../../src/db/errors.js";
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

const ACTION = "test.outside.called" as AuditAction;
const TEST_ACTIONS = {
  "test.outside.called": {
    targetKind: "test_item",
    stages: ["requested", "succeeded", "failed"] as const,
    details: Type.Object({}),
  },
};
const EFFECT = { action: ACTION, target: { kind: "test_item" } };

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

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      cb();
    },
  });
  return { lines, logger: createLogger("api", stream) };
}

const ctx = (): TenantContext => ({
  tenantId: seed.A.tenantId,
  requestId: newRequestId(),
  actor: { kind: "system" },
});

/** The tenant runner for runOutsideEffect: each call opens its own db.tx with a fresh context. */
const viaTx =
  (d: Pick<Db, "tx">) =>
  <T>(fn: (q: Query) => Promise<T>): Promise<T> =>
    d.tx(ctx(), fn);

const addSite = async (q: Query): Promise<void> => {
  await q.query("INSERT INTO app.sites (tenant_id, name, timezone) VALUES ($1, $2, 'UTC')", [
    seed.A.tenantId,
    `Site ${newRequestId()}`,
  ]);
};

async function outcomeRows() {
  const result = await superuser.query<{
    seq: string;
    stage: string;
    correlates_seq: string | null;
  }>(
    `SELECT seq::text AS seq, stage, correlates_seq::text AS correlates_seq FROM app.audit_events
     WHERE tenant_id = $1 AND action = $2 ORDER BY seq`,
    [seed.A.tenantId, ACTION],
  );
  return result.rows;
}

/** db.tx calls numbered from 1; `fail(n)` decides what call n does instead of committing. */
function flaky(fail: (n: number) => "commit" | "commit-then-lose" | Error) {
  let n = 0;
  const wrapped: Pick<Db, "tx"> = {
    async tx(c, fn, options) {
      n += 1;
      const plan = fail(n);
      if (plan instanceof Error) throw plan;
      const value = await db.tx(c, fn, options);
      if (plan === "commit-then-lose") {
        throw new AuditWriteFailed("acknowledgement lost", {
          cause: new Error("Connection terminated unexpectedly"),
        });
      }
      return value;
    },
  };
  return { wrapped, calls: () => n };
}

const busy = () =>
  new AuditWriteFailed("head lock", { cause: Object.assign(new Error("lock"), { code: "55P03" }) });

describe("runOutsideEffect", () => {
  it("records requested, makes the call, then records succeeded pointing at the request", async () => {
    const { logger, lines } = capture();
    const result = await withTestActions(TEST_ACTIONS, () =>
      runOutsideEffect(viaTx(db), EFFECT, addSite, () => Promise.resolve("invited"), logger),
    );
    expect(result).toBe("invited");
    const rows = await outcomeRows();
    expect(rows.map((r) => r.stage)).toEqual(["requested", "succeeded"]);
    expect(rows[1]?.correlates_seq).toBe(rows[0]?.seq);
    expect(lines.some((l) => l["event"] === "audit.outcome.unrecorded")).toBe(false);
  });

  it("records failed and rethrows when the call fails", async () => {
    const { logger } = capture();
    await expect(
      withTestActions(TEST_ACTIONS, () =>
        runOutsideEffect(
          viaTx(db),
          EFFECT,
          addSite,
          () => Promise.reject(new Error("refused")),
          logger,
        ),
      ),
    ).rejects.toThrow("refused");
    expect((await outcomeRows()).map((r) => r.stage)).toEqual(["requested", "failed"]);
  });

  it("after 3 failed outcome attempts, logs audit.outcome.unrecorded and still returns the call's result", async () => {
    const { logger, lines } = capture();
    const { wrapped, calls } = flaky((n) => (n === 1 ? "commit" : busy()));
    const result = await withTestActions(TEST_ACTIONS, () =>
      runOutsideEffect(viaTx(wrapped), EFFECT, addSite, () => Promise.resolve("sent"), logger),
    );
    expect(result).toBe("sent");
    expect(calls()).toBe(4); // transaction 1, then 3 outcome attempts
    const requested = (await outcomeRows())[0];
    expect((await outcomeRows()).map((r) => r.stage)).toEqual(["requested"]);
    expect(lines.find((l) => l["event"] === "audit.outcome.unrecorded")?.["requested_seq"]).toBe(
      requested?.seq,
    );
  });

  it("treats a unique violation on retry as recorded (the first attempt had committed)", async () => {
    const { logger, lines } = capture();
    const { wrapped } = flaky((n) => (n === 2 ? "commit-then-lose" : "commit"));
    await withTestActions(TEST_ACTIONS, () =>
      runOutsideEffect(viaTx(wrapped), EFFECT, addSite, () => Promise.resolve("sent"), logger),
    );
    expect((await outcomeRows()).map((r) => r.stage)).toEqual(["requested", "succeeded"]);
    expect(lines.some((l) => l["event"] === "audit.outcome.unrecorded")).toBe(false);
  });

  it("never makes the call when transaction 1 fails or its commit outcome is unknown", async () => {
    const { logger } = capture();
    for (const error of [busy(), new CommitOutcomeUnknown("lost")]) {
      let called = false;
      const { wrapped } = flaky(() => error);
      await expect(
        withTestActions(TEST_ACTIONS, () =>
          runOutsideEffect(
            viaTx(wrapped),
            EFFECT,
            addSite,
            () => {
              called = true;
              return Promise.resolve("sent");
            },
            logger,
          ),
        ),
      ).rejects.toBe(error);
      expect(called).toBe(false);
    }
  });
});
