// Synthetic test data: not real tenants or people (CLAUDE.md §5.2).
/**
 * The repair pass over the in-memory database and a scripted broker (F-31,
 * plan item 23): one pass at a time, and a tenant whose broker calls fail does
 * not stop the others. The steps themselves are in test/users/repair.int.test.ts.
 */
import { describe, expect, it } from "vitest";
import { BrokerUnavailable } from "../provision/broker-client.js";
import { FakeBroker, FakeDb } from "../testing/fakes.js";
import { createRepair, REPAIR_LOCK_KEY } from "./repair.js";

const logger = () => {
  const warnings: object[] = [];
  return {
    warnings,
    info: () => undefined,
    warn: (obj: object) => void warnings.push(obj),
    error: () => undefined,
  };
};

function setup() {
  const db = new FakeDb();
  db.audits = [];
  db.onQuery = () => [];
  const broker = new FakeBroker();
  const log = logger();
  return { db, broker, log, repair: createRepair({ db, broker, logger: log }) };
}

describe("the repair pass", () => {
  it("answers null while another process holds the pass", async () => {
    const { db, repair } = setup();
    db.heldLocks.add(REPAIR_LOCK_KEY);
    expect(await repair.runOnce()).toBeNull();
  });

  it("goes on with the next tenant when one tenant's broker calls fail", async () => {
    const { db, broker, log, repair } = setup();
    const a = db.addTenant("A (synthetic)");
    const b = db.addTenant("B (synthetic)");
    db.repairList = [a, b];
    broker.answers.taggedAccounts = (args) => {
      if ((args as { tenantId: string }).tenantId === a.tenantId)
        throw new BrokerUnavailable("down");
      return [];
    };
    const result = await repair.runOnce();
    expect([...(result?.keys() ?? [])]).toEqual([b.tenantId]);
    expect(log.warnings).toHaveLength(1);
  });
});
