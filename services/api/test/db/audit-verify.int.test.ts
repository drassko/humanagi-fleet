// The verifier (F-05, plan item 29): each tamper is made as the superuser with
// the append-only triggers disabled, then re-enabled with ENABLE ALWAYS; the
// verifier then reports it with exit code 1. A clean log gives 0, a run that
// cannot take the lock gives 2. runVerifier is called directly.
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAnchorRunner } from "../../src/audit/anchor-runner.js";
import { anchorFileName } from "../../src/audit/anchors.js";
import { runVerifier } from "../../src/audit/verify.js";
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
let anchorFile: string;

const quiet = () =>
  createLogger(
    "api",
    new Writable({
      write(_c, _e, cb) {
        cb();
      },
    }),
  );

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

const appendA = (n: number) =>
  db.tx(
    { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
    (q) => {
      for (let i = 0; i < n; i += 1)
        q.audit({ action: "audit.chain.opened", target: { kind: "tenant" } });
      return Promise.resolve();
    },
  );

/** Anchors the current heads into a fresh file and returns its path. */
async function anchorNow(): Promise<string> {
  const runner = startAnchorRunner(
    { db, logger: quiet(), intervalS: 3600, dir, lockKey: `test-${randomUUID()}` },
    false,
  );
  expect(await runner.runOnce()).toBe("ok");
  return join(dir, anchorFileName(new Date()));
}

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
  dir = await mkdtemp(join(tmpdir(), "verify-"));
  await appendA(5); // tenant A: rows 1–6
  anchorFile = await anchorNow();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Runs SQL as the superuser with the triggers disabled, then re-enabled as ALWAYS. */
async function tamper(...sql: string[]): Promise<void> {
  await superuser.query("BEGIN");
  try {
    await superuser.query(
      "ALTER TABLE app.audit_events DISABLE TRIGGER audit_events_append_only_row",
    );
    for (const s of sql) await superuser.query(s);
  } finally {
    await superuser.query(
      "ALTER TABLE app.audit_events ENABLE ALWAYS TRIGGER audit_events_append_only_row",
    );
    await superuser.query("COMMIT");
  }
}

async function verify(options: { anchors?: string[]; fromAnchor?: string; db?: Db } = {}) {
  const out: string[] = [];
  const code = await runVerifier({
    db: options.db ?? db,
    logger: quiet(),
    lockKey: `test-${randomUUID()}`,
    out: (line) => out.push(line),
    pollMs: 10,
    maxWaitMs: 100,
    ...(options.anchors === undefined ? {} : { anchors: options.anchors }),
    ...(options.fromAnchor === undefined ? {} : { fromAnchor: options.fromAnchor }),
  });
  return { code, out: out.join("\n") };
}

const A = () => seed.A.tenantId;

/** Rewrites row 3 of tenant A and every later hash, and the head: internally consistent. */
const forge = () => `DO $$
DECLARE r record; prev bytea; h bytea;
BEGIN
  SELECT hash INTO prev FROM app.audit_events WHERE tenant_id = '${A()}' AND seq = 2;
  FOR r IN SELECT * FROM app.audit_events WHERE tenant_id = '${A()}' AND seq >= 3 ORDER BY seq LOOP
    IF r.seq = 3 THEN r.request_id := 'forged'; END IF;
    h := app.audit_hash_v1(r.tenant_id, r.seq, r.recorded_at, r.actor_kind, r.actor_id, r.on_behalf_of,
      r.request_id, r.action, r.stage, r.correlates_seq, r.target_kind, r.target_id, r.reason, r.details, prev);
    UPDATE app.audit_events SET request_id = r.request_id, prev_hash = prev, hash = h
      WHERE tenant_id = r.tenant_id AND seq = r.seq;
    prev := h;
  END LOOP;
  UPDATE app.audit_heads SET hash = prev WHERE tenant_id = '${A()}';
END $$`;

describe("the verifier", () => {
  it("passes a clean log with its anchors (exit 0)", async () => {
    const { code, out } = await verify({ anchors: [anchorFile] });
    expect(out).toContain("audit log: ok");
    expect(code).toBe(0);
  });

  it("reports an edited row (hash_mismatch)", async () => {
    await tamper(
      `UPDATE app.audit_events SET request_id = 'edited' WHERE tenant_id = '${A()}' AND seq = 3`,
    );
    const { code, out } = await verify();
    expect(out).toContain(`${A()}: BROKEN at seq 3 (hash_mismatch)`);
    expect(code).toBe(1);
  });

  it("reports a deleted middle row (seq_gap)", async () => {
    await tamper(`DELETE FROM app.audit_events WHERE tenant_id = '${A()}' AND seq = 3`);
    const { code, out } = await verify();
    expect(out).toContain(`${A()}: BROKEN at seq 3 (seq_gap)`);
    expect(code).toBe(1);
  });

  it("reports two swapped rows", async () => {
    await tamper(
      `UPDATE app.audit_events SET seq = 1000 WHERE tenant_id = '${A()}' AND seq = 2`,
      `UPDATE app.audit_events SET seq = 2 WHERE tenant_id = '${A()}' AND seq = 3`,
      `UPDATE app.audit_events SET seq = 3 WHERE tenant_id = '${A()}' AND seq = 1000`,
    );
    const { code, out } = await verify();
    expect(out).toMatch(new RegExp(`${A()}: BROKEN at seq 2`));
    expect(code).toBe(1);
  });

  it("does not see a forged rewrite without anchors, and catches it with them (anchor_mismatch)", async () => {
    await tamper(forge());
    const without = await verify();
    expect(without.code).toBe(0);
    const withAnchors = await verify({ anchors: [anchorFile] });
    expect(withAnchors.out).toContain(`${A()}: BROKEN at anchored seq`);
    expect(withAnchors.out).toContain("anchor_mismatch");
    expect(withAnchors.code).toBe(1);
  });

  it("reports a truncated tail against the anchors (truncated)", async () => {
    await tamper(
      `DELETE FROM app.audit_events WHERE tenant_id = '${A()}' AND seq >= 5`,
      `UPDATE app.audit_heads SET seq = 4, hash = (SELECT hash FROM app.audit_events WHERE tenant_id = '${A()}' AND seq = 4) WHERE tenant_id = '${A()}'`,
    );
    expect((await verify()).code).toBe(0);
    const { code, out } = await verify({ anchors: [anchorFile] });
    expect(out).toContain("truncated");
    expect(code).toBe(1);
  });

  it("reports a chain missing whole, and writes no head (exit 1)", async () => {
    await tamper(
      `DELETE FROM app.audit_events WHERE tenant_id = '${seed.B.tenantId}'`,
      `DELETE FROM app.audit_heads WHERE tenant_id = '${seed.B.tenantId}'`,
    );
    const { code, out } = await verify();
    expect(out).toContain(`${seed.B.tenantId}: MISSING (chain_missing)`);
    expect(code).toBe(1);
    const heads = await superuser.query("SELECT 1 FROM app.audit_heads WHERE tenant_id = $1", [
      seed.B.tenantId,
    ]);
    expect(heads.rows).toEqual([]);
  });

  it("stays ok when rows are appended during the run", async () => {
    let appended = false;
    const appending: Db = {
      ...db,
      auditPage: async (...args) => {
        if (!appended) {
          appended = true;
          await appendA(3);
        }
        return db.auditPage(...args);
      },
    };
    const { code } = await verify({ db: appending });
    expect(appended).toBe(true);
    expect(code).toBe(0);
  });

  it("reports and skips an unparseable anchor line", async () => {
    const path = join(dir, "with-torn.ndjson");
    await writeFile(path, `${await readFile(anchorFile, "utf8")}{"at": "torn\n`);
    const { code, out } = await verify({ anchors: [path] });
    expect(out).toContain("unparseable anchor line, skipped");
    expect(code).toBe(0);
  });

  it("with --from-anchor checks only the rows after the anchor", async () => {
    await appendA(2);
    await tamper(
      `UPDATE app.audit_events SET request_id = 'edited' WHERE tenant_id = '${A()}' AND seq = 3`,
    );
    // Row 3 is before the anchor (row 6), and the anchored row still matches.
    expect((await verify({ fromAnchor: anchorFile })).code).toBe(0);
    expect((await verify()).code).toBe(1);
  });

  it("gives exit 2 when it cannot take the runner's lock", async () => {
    const lockKey = `test-${randomUUID()}`;
    const out: string[] = [];
    const code = await db.withExclusiveRun(lockKey, () =>
      runVerifier({
        db,
        logger: quiet(),
        lockKey,
        out: (l) => out.push(l),
        pollMs: 10,
        maxWaitMs: 50,
      }),
    );
    expect(code).toBe(2);
    expect(out.join("\n")).toContain("could not take the anchor runner's lock");
  });
});
