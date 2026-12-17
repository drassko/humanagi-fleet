/**
 * runOutsideEffect's F-31 hooks over a fake transaction runner (plan item 18):
 * a refusal recorded as failed, the complete writes in the outcome
 * transaction, and an unrecorded outcome with writes thrown. The base rule is
 * in test/db/outside-effect.int.test.ts against PostgreSQL.
 */
import { describe, expect, it } from "vitest";
import type { Query } from "../audited-tx.js";
import type { AuditEntry } from "./entry.js";
import { OutcomeUnrecorded, runOutsideEffect, type TxRunner } from "./outside-effect.js";

const EFFECT = { action: "users.invitation.created" as const, target: { kind: "membership" } };
const quiet = { error: () => undefined };

/** Records each transaction's queries and audit entries; `failFrom` makes later transactions fail. */
function fakeRunner(failFrom = Infinity) {
  const txs: { sql: string[]; audits: AuditEntry[] }[] = [];
  const run: TxRunner = async (fn) => {
    const tx = { sql: [] as string[], audits: [] as AuditEntry[] };
    txs.push(tx);
    let seq = 0n;
    const q: Query = {
      query: (sql) => {
        tx.sql.push(sql);
        return Promise.resolve([]);
      },
      audit: (entry) => {
        tx.audits.push(entry);
        seq += 1n;
        return { seq };
      },
      afterCommit: () => undefined,
      afterAudit: () => undefined,
    };
    const value = await fn(q);
    if (txs.length >= failFrom) throw new Error("commit failed");
    return value;
  };
  return { run, txs };
}

describe("runOutsideEffect's hooks (F-31)", () => {
  it("records a refusal as failed and returns the result", async () => {
    const { run, txs } = fakeRunner();
    const result = await runOutsideEffect(
      run,
      EFFECT,
      () => Promise.resolve(),
      () => Promise.resolve({ kind: "pending-elsewhere" }),
      quiet,
      {
        refused: (r) => r.kind !== "new",
        complete: () => Promise.reject(new Error("must not run on a refusal")),
      },
    );
    expect(result).toEqual({ kind: "pending-elsewhere" });
    expect(txs.map((t) => t.audits.map((a) => a.stage))).toEqual([["requested"], ["failed"]]);
  });

  it("makes the complete writes in the outcome transaction, before succeeded", async () => {
    const { run, txs } = fakeRunner();
    await runOutsideEffect(
      run,
      EFFECT,
      () => Promise.resolve(),
      () => Promise.resolve({ kind: "new" }),
      quiet,
      { complete: async (q) => void (await q.query("INSERT INTO app.memberships")) },
    );
    expect(txs[1]?.sql).toEqual(["INSERT INTO app.memberships"]);
    expect(txs[1]?.audits.map((a) => a.stage)).toEqual(["succeeded"]);
  });

  it("throws OutcomeUnrecorded when the outcome with writes never commits", async () => {
    const { run } = fakeRunner(2);
    await expect(
      runOutsideEffect(
        run,
        EFFECT,
        () => Promise.resolve(),
        () => Promise.resolve({ kind: "new" }),
        quiet,
        { complete: () => Promise.resolve() },
      ),
    ).rejects.toBeInstanceOf(OutcomeUnrecorded);
  });

  it("still returns the call's result without complete, as before", async () => {
    const { run } = fakeRunner(2);
    await expect(
      runOutsideEffect(
        run,
        EFFECT,
        () => Promise.resolve(),
        () => Promise.resolve(7),
        quiet,
      ),
    ).resolves.toBe(7);
  });
});
