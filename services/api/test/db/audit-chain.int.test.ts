// The audit chains in the database (F-05, plan item 12): ordering under
// concurrency, the head lock, append-only triggers, cross-anchoring, access,
// the append and status rules, and hash version 1 against the shared vectors.
import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, TX_PRELUDE, type Db } from "../../src/db/index.js";
import {
  newRequestId,
  resetTenantTables,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";

interface Vector {
  name: string;
  input: Record<string, string | null>;
  bytes_hex: string;
  hash_hex: string;
}
const vectors = (
  JSON.parse(
    readFileSync(new URL("../fixtures/synthetic/hash-vectors.json", import.meta.url), "utf8"),
  ) as { vectors: Vector[] }
).vectors;

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"), { max: 25 });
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

const SYSTEM = { kind: "system" } as const;

/** One audited change under tenant A, through the real write path. */
const appendA = () =>
  db.tx({ tenantId: seed.A.tenantId, requestId: newRequestId(), actor: SYSTEM }, (q) => {
    q.audit({ action: "audit.chain.opened", target: { kind: "tenant" } });
    return Promise.resolve();
  });

/**
 * A raw tenant transaction as humanagi_api, for calling the functions directly.
 * Always rolled back, so it leaves the chains as they were.
 */
async function rawTenant<T>(
  tenantId: string,
  settings: { actorKind: string; actorId?: string; personId?: string },
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const c = await connect("humanagi_api");
  try {
    await c.query(TX_PRELUDE);
    await c.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.request_id', 'test-raw', true), set_config('app.actor_kind', $2, true), set_config('app.actor_id', $3, true), set_config('app.person_id', $4, true)",
      [tenantId, settings.actorKind, settings.actorId ?? "", settings.personId ?? ""],
    );
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    await c.end();
  }
}

const rawAppend = (c: pg.Client, args: { action?: string; stage?: string; correlates?: string }) =>
  c.query<{ seq: string }>(
    "SELECT out_seq::text AS seq FROM app.audit_append($1, $2, $3::bigint, 'tenant', NULL, NULL, '{}')",
    [args.action ?? "audit.chain.opened", args.stage ?? "done", args.correlates ?? null],
  );

describe("ordering", () => {
  it("20 concurrent appends give a gapless, correctly linked chain", async () => {
    await Promise.all(Array.from({ length: 20 }, () => appendA()));
    const rows = await superuser.query<{ seq: string; ok: boolean; linked: boolean }>(
      `SELECT e.seq::text AS seq,
         e.hash = app.audit_hash_v1(e.tenant_id, e.seq, e.recorded_at, e.actor_kind, e.actor_id,
           e.on_behalf_of, e.request_id, e.action, e.stage, e.correlates_seq, e.target_kind,
           e.target_id, e.reason, e.details, e.prev_hash) AS ok,
         e.seq = 1 OR e.prev_hash = (SELECT p.hash FROM app.audit_events p
                                    WHERE p.tenant_id = e.tenant_id AND p.seq = e.seq - 1) AS linked
       FROM app.audit_events e WHERE e.tenant_id = $1 ORDER BY e.seq`,
      [seed.A.tenantId],
    );
    expect(rows.rows.map((r) => Number(r.seq))).toEqual(
      Array.from({ length: 21 }, (_, i) => i + 1),
    );
    expect(rows.rows.every((r) => r.ok && r.linked)).toBe(true);
    const head = await superuser.query<{ seq: string }>(
      "SELECT seq::text AS seq FROM app.audit_heads WHERE tenant_id = $1",
      [seed.A.tenantId],
    );
    expect(head.rows).toEqual([{ seq: "21" }]);
  });

  it("a head lock held past 5 s fails the next writer with 55P03", async () => {
    const holder = await connect("postgres");
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM app.audit_heads WHERE tenant_id = $1 FOR UPDATE", [
        seed.A.tenantId,
      ]);
      await rawTenant(seed.A.tenantId, { actorKind: "system" }, (c) =>
        expectSqlState(rawAppend(c, {}), "55P03"),
      );
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
  });

  it("a rolled-back append leaves no row and no head change", async () => {
    const before = await superuser.query(
      "SELECT seq, hash FROM app.audit_heads WHERE tenant_id = $1",
      [seed.A.tenantId],
    );
    await rawTenant(seed.A.tenantId, { actorKind: "system" }, (c) => rawAppend(c, {}));
    const after = await superuser.query(
      "SELECT seq, hash FROM app.audit_heads WHERE tenant_id = $1",
      [seed.A.tenantId],
    );
    expect(after.rows).toEqual(before.rows);
  });
});

describe("append-only triggers", () => {
  const refused = async (sql: string, setup: string[] = []) => {
    await superuser.query("BEGIN");
    try {
      for (const s of setup) await superuser.query(s);
      const err = await expectSqlState(superuser.query(sql), "P0001");
      expect(err.message).toBe("audit rows are append-only");
      expect(err.hint).toBe("humanagi:audit-append-only");
    } finally {
      await superuser.query("ROLLBACK");
    }
  };

  it("refuse UPDATE, DELETE and TRUNCATE as the superuser", async () => {
    await refused("UPDATE app.audit_events SET reason = 'x'");
    await refused("DELETE FROM app.audit_events");
    await refused("TRUNCATE app.audit_events");
    await refused("UPDATE app.platform_audit_events SET reason = 'x'");
    await refused("TRUNCATE app.platform_audit_events");
  });

  it("refuse UPDATE and DELETE as the owner", async () => {
    const asOwner = [
      "SET LOCAL ROLE humanagi_owner",
      `SELECT set_config('app.tenant_id', '${seed.A.tenantId}', true)`,
    ];
    await refused("UPDATE app.audit_events SET reason = 'x'", asOwner);
    await refused("DELETE FROM app.audit_events", asOwner);
    await refused("TRUNCATE app.audit_events", ["SET LOCAL ROLE humanagi_owner"]);
  });

  it("refuse UPDATE, DELETE and TRUNCATE in a session_replication_role = replica session", async () => {
    const replica = ["SET LOCAL session_replication_role = replica"];
    await refused("UPDATE app.audit_events SET reason = 'x'", replica);
    await refused("DELETE FROM app.audit_events", replica);
    await refused("TRUNCATE app.audit_events", replica);
    await refused("TRUNCATE app.platform_audit_events", replica);
  });
});

describe("chains", () => {
  it("a tenant chain's row 1 links to the platform row that opened it", async () => {
    const result = await superuser.query<{ linked: boolean; details: string; opened: string }>(
      `SELECT t.prev_hash = p.hash AS linked, t.details->>'opened_seq' AS details, p.seq::text AS opened
       FROM app.audit_events t
       JOIN app.platform_audit_events p
         ON p.action = 'audit.tenant_chain.opened' AND p.target_id = t.tenant_id
       WHERE t.tenant_id = $1 AND t.seq = 1`,
      [seed.A.tenantId],
    );
    const row = result.rows[0];
    expect(row?.linked).toBe(true);
    expect(row?.details).toBe(row?.opened);
  });

  it("app.audit_open_missing_chains opens a chain for a tenant that has none", async () => {
    const created = await superuser.query<{ id: string }>(
      "INSERT INTO app.tenants (name, keycloak_org_id) VALUES ('Tenant C (synthetic)', $1) RETURNING id",
      [`org-c-${newRequestId()}`],
    );
    const id = created.rows[0]?.id;
    await superuser.query("SELECT app.audit_open_missing_chains()");
    const heads = await superuser.query("SELECT seq FROM app.audit_heads WHERE tenant_id = $1", [
      id,
    ]);
    expect(heads.rows).toEqual([{ seq: "1" }]);
  });

  it("app.audit_init_platform_chain is idempotent", async () => {
    const count = () => superuser.query("SELECT count(*)::int AS n FROM app.platform_audit_events");
    const before = await count();
    await superuser.query("SELECT app.audit_init_platform_chain()");
    expect((await count()).rows).toEqual(before.rows);
  });

  it("a second open of the same tenant's chain is refused", async () => {
    const err = await expectSqlState(
      platform.query("SELECT app.audit_open_tenant_chain($1, 'system', NULL, 'test')", [
        seed.A.tenantId,
      ]),
      "P0001",
    );
    expect(err.message).toBe("audit chain already open");
  });
});

describe("access", () => {
  it("humanagi_api may not append to the platform chain or open tenant chains", async () => {
    const api = await connect("humanagi_api");
    try {
      await expectSqlState(
        api.query(
          "SELECT app.platform_audit_append('audit.chain.opened', 'done', NULL, 'tenant', NULL, NULL, '{}', 'system', NULL, NULL, 'x')",
        ),
        "42501",
      );
      await expectSqlState(
        api.query("SELECT app.audit_open_tenant_chain($1, 'system', NULL, 'x')", [seed.A.tenantId]),
        "42501",
      );
    } finally {
      await api.end();
    }
  });

  it("app.audit_chains returns tenant IDs, in_tenants and opened_seq only", async () => {
    const chains = await db.auditChains();
    expect(chains.map((c) => c.tenantId).sort()).toEqual([seed.A.tenantId, seed.B.tenantId].sort());
    expect(chains.every((c) => c.inTenants && c.openedSeq !== null)).toBe(true);
    expect(Object.keys(chains[0] ?? {}).sort()).toEqual(["inTenants", "openedSeq", "tenantId"]);
  });

  it("app.audit_chain_status returns only the current tenant's head", async () => {
    await appendA();
    expect((await db.auditChainStatus(seed.A.tenantId))?.seq).toBe(2n);
    expect((await db.auditChainStatus(seed.B.tenantId))?.seq).toBe(1n);
  });
});

describe("append checks", () => {
  it("refuse a person actor that is not the current person", async () => {
    const err = await rawTenant(
      seed.A.tenantId,
      { actorKind: "person", actorId: seed.persons.p1, personId: seed.persons.p2 },
      (c) => expectSqlState(rawAppend(c, {}), "P0001"),
    );
    expect(err.message).toBe("audit actor is not the current person");
    expect(err.hint).toBe("humanagi:audit-actor");
  });

  it("refuse an unknown actor kind, and a person without an ID", async () => {
    for (const settings of [{ actorKind: "visitor" }, { actorKind: "person" }]) {
      const err = await rawTenant(seed.A.tenantId, settings, (c) =>
        expectSqlState(rawAppend(c, {}), "P0001"),
      );
      expect(err.message).toBe("audit actor not set");
    }
  });

  it("refuse an outcome without a matching requested row", async () => {
    const err = await rawTenant(seed.A.tenantId, { actorKind: "system" }, (c) =>
      expectSqlState(rawAppend(c, { stage: "succeeded", correlates: "1" }), "P0001"),
    );
    expect(err.message).toBe("audit outcome has no request");
    expect(err.hint).toBe("humanagi:audit-correlates");
  });

  it("allow one outcome per stage per request", async () => {
    await rawTenant(seed.A.tenantId, { actorKind: "system" }, async (c) => {
      const action = "test.item.updated";
      const requested = await rawAppend(c, { action, stage: "requested" });
      const seq = requested.rows[0]?.seq ?? "";
      await rawAppend(c, { action, stage: "succeeded", correlates: seq });
      await expectSqlState(rawAppend(c, { action, stage: "succeeded", correlates: seq }), "23505");
    });
  });
});

describe("status rules", () => {
  it("never set broken back to ok, and never raise broken_at_seq", async () => {
    await db.recordAuditStatus(seed.A.tenantId, {
      verifiedSeq: 1n,
      state: "broken",
      brokenAtSeq: 5n,
      brokenReason: "hash_mismatch",
    });
    const back = await expectSqlState(
      db.recordAuditStatus(seed.A.tenantId, { verifiedSeq: 1n, state: "ok" }),
      "P0001",
    );
    expect(back.message).toBe("audit status cannot go from broken to ok");
    await expectSqlState(
      db.recordAuditStatus(seed.A.tenantId, {
        verifiedSeq: 1n,
        state: "broken",
        brokenAtSeq: 7n,
        brokenReason: "hash_mismatch",
      }),
      "P0001",
    );
    await db.recordAuditStatus(seed.A.tenantId, {
      verifiedSeq: 1n,
      state: "broken",
      brokenAtSeq: 3n,
      brokenReason: "truncated",
    });
    const status = await db.auditChainStatus(seed.A.tenantId);
    expect(status).toMatchObject({ state: "broken", brokenAtSeq: 3n, brokenReason: "truncated" });
  });

  it("keep the stored verified_seq when given a lower one", async () => {
    await db.recordAuditStatus(seed.A.tenantId, { verifiedSeq: 1n, state: "ok" });
    await db.recordAuditStatus(seed.A.tenantId, { verifiedSeq: 0n, state: "ok" });
    expect((await db.auditChainStatus(seed.A.tenantId))?.verifiedSeq).toBe(1n);
  });
});

describe("hash version 1", () => {
  it.each(vectors.map((v) => [v.name, v] as const))(
    "the database matches the vector: %s",
    async (_name, v) => {
      const i = v.input;
      const args = [
        i["chain"],
        i["seq"],
        i["recorded_at_us"],
        i["actor_kind"],
        i["actor_id"],
        i["on_behalf_of"],
        i["request_id"],
        i["action"],
        i["stage"],
        i["correlates_seq"],
        i["target_kind"],
        i["target_id"],
        i["reason"],
        i["details_text"],
        i["prev_hash_hex"],
      ];
      const params = `$1::uuid, $2::bigint, timestamptz 'epoch' + ($3 || ' microseconds')::interval,
        $4, $5::uuid, $6::uuid, $7, $8, $9, $10::bigint, $11, $12::uuid, $13, $14::jsonb, decode($15, 'hex')`;
      const result = await superuser.query<{ bytes: string; hash: string; text: string }>(
        `SELECT encode(app.audit_bytes_v1(${params}), 'hex') AS bytes,
                encode(app.audit_hash_v1(${params}), 'hex') AS hash,
                $14::jsonb::text AS text`,
        args,
      );
      expect(result.rows[0]).toEqual({
        bytes: v.bytes_hex,
        hash: v.hash_hex,
        text: i["details_text"],
      });
    },
  );
});
