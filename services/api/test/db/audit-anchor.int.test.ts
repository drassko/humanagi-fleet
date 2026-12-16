// The anchor runner (F-05, plan item 29): one log line per chain and a summary,
// one file line, skipped/failed/partial runs, torn lines, catch-up within the
// budget after the file is lost, and the rolling sweep. Each test uses its own
// lock key, a temporary directory, small budgets and runOnce.
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAnchorRunner, type AnchorRunner } from "../../src/audit/anchor-runner.js";
import { anchorFileName, parseAnchorLine, type AnchorLine } from "../../src/audit/anchors.js";
import { createDb, type Db } from "../../src/db/index.js";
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
let dir: string;
let lines: Record<string, unknown>[];
let runner: AnchorRunner;

function capture() {
  const out: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      out.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      cb();
    },
  });
  return { out, logger: createLogger("api", stream) };
}

function newRunner(overrides: { dir?: string; newRowBudget?: number; sweepBudget?: number } = {}) {
  const { out, logger } = capture();
  lines = out;
  return startAnchorRunner(
    {
      db,
      logger,
      intervalS: 3600,
      dir: overrides.dir ?? dir,
      lockKey: `test-${randomUUID()}`,
      newRowBudget: overrides.newRowBudget ?? 50,
      sweepBudget: overrides.sweepBudget ?? 20,
    },
    false,
  );
}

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
  dir = await mkdtemp(join(tmpdir(), "anchors-"));
  runner = newRunner();
});

afterEach(async () => {
  await runner.stop();
  await rm(dir, { recursive: true, force: true });
});

/** `n` audited changes under tenant A. */
const appendA = (n: number) =>
  db.tx(
    { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
    (q) => {
      for (let i = 0; i < n; i += 1)
        q.audit({ action: "audit.chain.opened", target: { kind: "tenant" } });
      return Promise.resolve();
    },
  );

async function fileLines(): Promise<AnchorLine[]> {
  const text = await readFile(join(dir, anchorFileName(new Date())), "utf8");
  return text
    .split("\n")
    .filter((t) => t !== "")
    .map((t) => parseAnchorLine(t))
    .filter((l): l is AnchorLine => l !== null);
}

const events = (name: string) => lines.filter((l) => l["event"] === name);

describe("the anchor runner", () => {
  it("writes one log line per chain, a summary line and one file line", async () => {
    expect(await runner.runOnce()).toBe("ok");
    expect(
      events("audit.anchor")
        .map((l) => l["chain"])
        .sort(),
    ).toEqual(["platform", seed.A.tenantId, seed.B.tenantId].sort());
    expect(events("audit.anchor.run")).toHaveLength(1);
    expect(events("audit.anchor.run")[0]).toMatchObject({ outcome: "ok" });
    const written = await fileLines();
    expect(written).toHaveLength(1);
    expect(written[0]?.tenants.map((t) => t.seq)).toEqual(["1", "1"]);
    expect(written[0]?.last_success_at).toBe(written[0]?.at);
  });

  it("is skipped while another process holds the lock", async () => {
    const lockKey = `test-${randomUUID()}`;
    const { logger, out } = capture();
    const other = startAnchorRunner({ db, logger, intervalS: 3600, dir, lockKey }, false);
    const outcome = await db.withExclusiveRun(lockKey, () => other.runOnce());
    expect(outcome).toBe("skipped");
    expect(out.find((l) => l["event"] === "audit.anchor.run")).toMatchObject({
      outcome: "skipped",
      last_success_at: null,
    });
    await expect(readdir(dir)).resolves.toEqual([]);
  });

  it("logs the last successful run's time on a skipped run", async () => {
    expect(await runner.runOnce()).toBe("ok");
    const last = (await fileLines())[0]?.last_success_at;
    expect(last).toBeDefined();
    const lockKey = `test-${randomUUID()}`;
    const { logger, out } = capture();
    const other = startAnchorRunner({ db, logger, intervalS: 3600, dir, lockKey }, false);
    expect(await db.withExclusiveRun(lockKey, () => other.runOnce())).toBe("skipped");
    expect(out.find((l) => l["event"] === "audit.anchor.run")).toMatchObject({
      outcome: "skipped",
      last_success_at: last,
    });
  });

  it("stop() waits for a run in progress", async () => {
    let settled = false;
    const run = runner.runOnce().then((o) => {
      settled = true;
      return o;
    });
    await runner.stop(5_000);
    expect(settled).toBe(true);
    expect(await run).toBe("ok");
  });

  it("reports an unwritable directory as failed, with last_success_at", async () => {
    const file = join(dir, "not-a-directory");
    await writeFile(file, "");
    runner = newRunner({ dir: file });
    expect(await runner.runOnce()).toBe("failed");
    const summary = events("audit.anchor.run")[0];
    expect(summary).toMatchObject({ outcome: "failed" });
    expect(summary).toHaveProperty("last_success_at");
  });

  it("is partial when one chain's head is locked, and does not move last_success_at", async () => {
    expect(await runner.runOnce()).toBe("ok");
    const first = (await fileLines())[0];
    const holder = await connect("postgres");
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM app.audit_heads WHERE tenant_id = $1 FOR UPDATE", [
        seed.A.tenantId,
      ]);
      expect(await runner.runOnce()).toBe("partial");
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
    const second = (await fileLines())[1];
    expect(second?.last_success_at).toBe(first?.last_success_at);
    expect(events("audit.chain.check_failed")[0]).toMatchObject({ chain: seed.A.tenantId });
  });

  it("falls back past a torn last line, and starts its own line on a new line", async () => {
    expect(await runner.runOnce()).toBe("ok");
    const path = join(dir, anchorFileName(new Date()));
    const valid = await readFile(path, "utf8");
    await writeFile(path, `${valid}{"at": "torn`);
    expect(await runner.runOnce()).toBe("ok");
    expect(events("audit.anchor.torn")).toHaveLength(1);
    expect(await fileLines()).toHaveLength(2);
  });

  it("after the file is lost, catches up from row 1 within the budget over several runs", async () => {
    await appendA(120);
    expect(await runner.runOnce()).toBe("ok");
    await rm(dir, { recursive: true });
    dir = await mkdtemp(join(tmpdir(), "anchors-"));
    runner = newRunner();
    const seqs: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      expect(await runner.runOnce()).toBe("ok");
      const last = (await fileLines()).at(-1);
      seqs.push(last?.tenants.find((t) => t.tenant_id === seed.A.tenantId)?.seq ?? "-");
    }
    expect(seqs.map(Number)).toEqual([...seqs.map(Number)].sort((a, b) => a - b));
    expect(seqs.at(-1)).toBe("121");
    expect(Number(seqs[0])).toBeLessThan(121);
  });

  it("the sweep records its position, wraps, and finds an in-place edit that kept the stored hash", async () => {
    await appendA(10);
    runner = newRunner({ sweepBudget: 4 });
    expect(await runner.runOnce()).toBe("ok");
    // An edit of row 3's content that leaves its stored hash as it was.
    await superuser.query("BEGIN");
    await superuser.query(
      "ALTER TABLE app.audit_events DISABLE TRIGGER audit_events_append_only_row",
    );
    await superuser.query(
      "UPDATE app.audit_events SET request_id = 'tampered' WHERE tenant_id = $1 AND seq = 3",
      [seed.A.tenantId],
    );
    await superuser.query(
      "ALTER TABLE app.audit_events ENABLE ALWAYS TRIGGER audit_events_append_only_row",
    );
    await superuser.query("COMMIT");
    for (let i = 0; i < 12 && events("audit.chain.broken").length === 0; i += 1)
      await runner.runOnce();
    expect(events("audit.chain.broken")[0]).toMatchObject({
      chain: seed.A.tenantId,
      seq: "3",
      reason: "hash_mismatch",
      found_by: "sweep",
    });
    const status = await db.auditChainStatus(seed.A.tenantId);
    expect(status).toMatchObject({
      state: "broken",
      brokenAtSeq: 3n,
      brokenReason: "hash_mismatch",
    });
    expect((await fileLines()).some((l) => l.tenants.some((t) => t.swept !== "0"))).toBe(true);
  });
});
