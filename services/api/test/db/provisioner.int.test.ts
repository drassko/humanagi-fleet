// The provisioner's database rights and the F-39 provisioning functions
// (design docs/designs/F-39-super-admin-create-tenant.md, plan item 7).
// Everything runs as humanagi_provisioner unless stated. Synthetic data only.
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runVerifier } from "../../src/audit/verify.js";
import { createDb, type Db } from "../../src/db/index.js";
import {
  resetTenantTables,
  seedPerson,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";

let superuser: pg.Client;
let platform: pg.Client;
let prov: pg.Client;
let db: Db;
let seed: Seeded;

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
  prov = await connect("humanagi_provisioner");
  db = createDb(dbConfig("humanagi_api"));
});

afterAll(async () => {
  await db.close();
  await prov.end();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
});

// Both chains verify after every case.
afterEach(async () => {
  const out: string[] = [];
  const code = await runVerifier({
    db,
    logger: quiet(),
    lockKey: `test-${randomUUID()}`,
    out: (line) => out.push(line),
    pollMs: 10,
    maxWaitMs: 100,
  });
  expect({ code, out: out.join("\n") }).toMatchObject({ code: 0 });
});

const rid = () => `test:${randomUUID()}`;

async function scalar<T>(c: pg.Client, sql: string, params: unknown[] = []): Promise<T> {
  const r = await c.query<{ v: T }>(sql, params);
  return r.rows[0]?.v as T;
}

/** A new tenant through the provisioning functions: inserted, chain open, optionally active. */
async function newTenant(active: boolean): Promise<string> {
  const id = await scalar<string>(prov, "SELECT app.prov_insert_tenant($1, $2) AS v", [
    `Tenant ${randomUUID()} (synthetic)`,
    `org-${randomUUID()}`,
  ]);
  await prov.query("SELECT app.prov_open_tenant_chain($1, $2)", [id, rid()]);
  if (active) await prov.query("SELECT app.prov_set_tenant_active($1)", [id]);
  return id;
}

function invite(
  tenantId: string,
  personId: string,
  options: { reason?: string | null; platformSeq?: number; requestId?: string } = {},
) {
  return prov.query<{ out_membership_id: string; out_outcome: string }>(
    `SELECT out_membership_id, out_outcome FROM app.prov_invite_tenant_admin(
       $1, $2, $3, now() + interval '7 days', NULL, true, $4, $5, $6)`,
    [
      tenantId,
      personId,
      randomUUID(),
      options.requestId ?? rid(),
      options.platformSeq ?? 1,
      options.reason ?? null,
    ],
  );
}

async function expectHint(action: Promise<unknown>, hint: string): Promise<void> {
  const err = await expectSqlState(action, "P0001");
  expect(err.hint).toBe(hint);
}

async function head(tenantId: string): Promise<{ seq: string; hash: string }> {
  const r = await superuser.query<{ seq: string; hash: string }>(
    "SELECT seq::text, encode(hash, 'hex') AS hash FROM app.audit_heads WHERE tenant_id = $1",
    [tenantId],
  );
  const row = r.rows[0];
  if (!row) throw new Error("no head");
  return row;
}

describe("what the provisioner is refused", () => {
  it.each([
    "app.tenants",
    "app.persons",
    "app.platform_grants",
    "app.memberships",
    "app.console_sessions",
  ])("SELECT on %s", async (table) => {
    await expectSqlState(prov.query(`SELECT * FROM ${table}`), "42501");
  });

  it("INSERT on app.platform_grants", async () => {
    await expectSqlState(
      prov.query("INSERT INTO app.platform_grants (person_id, role) VALUES ($1, 'super_admin')", [
        seed.persons.spare,
      ]),
      "42501",
    );
  });

  it.each([
    ["app.session_delete_by_person($1)", [randomUUID()]],
    ["app.provision_tenant_admin($1, $2, 'x')", [randomUUID(), randomUUID()]],
    ["app.audit_append('a', 'done', NULL, 'tenant', NULL, NULL, '{}')", []],
    ["app.audit_open_tenant_chain($1, 'system', NULL, 'x')", [randomUUID()]],
    [
      "app.platform_audit_append('a', 'done', NULL, 'tenant', NULL, NULL, '{}', 'system', NULL, NULL, 'x')",
      [],
    ],
  ] as const)("EXECUTE on %s", async (call, params) => {
    await expectSqlState(prov.query(`SELECT ${call}`, [...params]), "42501");
  });
});

describe("the tenant functions", () => {
  it("inserts a provisioning tenant and finds it by organization and by ID", async () => {
    const org = `org-${randomUUID()}`;
    const id = await scalar<string>(
      prov,
      "SELECT app.prov_insert_tenant('T (synthetic)', $1) AS v",
      [org],
    );
    const byOrg = await prov.query("SELECT * FROM app.prov_tenant_by_org($1)", [org]);
    expect(byOrg.rows).toEqual([
      expect.objectContaining({ out_id: id, out_org_id: org, out_status: "provisioning" }),
    ]);
    const byId = await prov.query("SELECT out_id FROM app.prov_tenant($1)", [id]);
    expect(byId.rows).toEqual([{ out_id: id }]);
    // Every tenant has a chain, or the verifier after each case reports it.
    await prov.query("SELECT app.prov_open_tenant_chain($1, $2)", [id, rid()]);
  });

  it("sets the same domains twice: changed, then unchanged", async () => {
    const id = await newTenant(false);
    const domains = [`${randomUUID()}.example`];
    const sql = "SELECT app.prov_set_email_domains($1, $2::text[]) AS v";
    expect(await scalar<boolean>(prov, sql, [id, domains])).toBe(true);
    expect(await scalar<boolean>(prov, sql, [id, domains])).toBe(false);
  });

  it("refuses another tenant's domain", async () => {
    const domain = `${randomUUID()}.example`;
    await prov.query("SELECT app.prov_set_email_domains($1, $2::text[])", [
      seed.A.tenantId,
      [domain],
    ]);
    await expectHint(
      prov.query("SELECT app.prov_set_email_domains($1, $2::text[])", [seed.B.tenantId, [domain]]),
      "humanagi:domain-taken",
    );
  });

  it("lets one of two concurrent claims on a domain succeed", async () => {
    const domain = `${randomUUID()}.example`;
    const other = await connect("humanagi_provisioner");
    try {
      await prov.query("BEGIN");
      await prov.query("SELECT app.prov_set_email_domains($1, $2::text[])", [
        seed.A.tenantId,
        [domain],
      ]);
      await other.query("BEGIN");
      // Waits for the first transaction's lock.
      const second = other.query("SELECT app.prov_set_email_domains($1, $2::text[])", [
        seed.B.tenantId,
        [domain],
      ]);
      await prov.query("COMMIT");
      await expectHint(second, "humanagi:domain-taken");
      await other.query("ROLLBACK");
    } finally {
      await other.end();
    }
    const owners = await superuser.query<{ id: string }>(
      "SELECT id FROM app.tenants WHERE $1 = ANY (email_domains)",
      [domain],
    );
    expect(owners.rows).toEqual([{ id: seed.A.tenantId }]);
  });

  it("opens a chain once", async () => {
    const id = await scalar<string>(
      prov,
      "SELECT app.prov_insert_tenant('T (synthetic)', $1) AS v",
      [`org-${randomUUID()}`],
    );
    const sql = "SELECT app.prov_open_tenant_chain($1, $2) AS v";
    expect(await scalar<boolean>(prov, sql, [id, rid()])).toBe(true);
    expect(await scalar<boolean>(prov, sql, [id, rid()])).toBe(false);
  });

  it("activates only a provisioning tenant", async () => {
    const id = await newTenant(false);
    const sql = "SELECT app.prov_set_tenant_active($1) AS v";
    expect(await scalar<boolean>(prov, sql, [id])).toBe(true);
    expect(await scalar<boolean>(prov, sql, [id])).toBe(false);
    await superuser.query("UPDATE app.tenants SET status = 'suspended' WHERE id = $1", [id]);
    expect(await scalar<boolean>(prov, sql, [id])).toBe(false);
    expect(
      await scalar<string>(superuser, "SELECT status AS v FROM app.tenants WHERE id = $1", [id]),
    ).toBe("suspended");
  });
});

describe("prov_invite_check", () => {
  const check = (id: string) => scalar<string>(prov, "SELECT app.prov_invite_check($1) AS v", [id]);

  it("answers each of its four results", async () => {
    expect(await check(randomUUID())).toBe("tenant-not-found");
    expect(await check(await newTenant(false))).toBe("tenant-not-active");
    expect(await check(seed.A.tenantId)).toBe("tenant-has-admins");
    const fresh = await newTenant(true);
    expect(await check(fresh)).toBe("ok");
    // An invited admin does not count.
    await invite(fresh, seed.persons.spare);
    expect(await check(fresh)).toBe("ok");
  });
});

describe("prov_tenants", () => {
  it("awaits the first admin until an admin's membership is active", async () => {
    const fresh = await newTenant(true);
    await invite(fresh, seed.persons.spare);
    const awaiting = async (id: string) =>
      (
        await prov.query<{ out_awaiting_first_admin: boolean }>(
          "SELECT out_awaiting_first_admin FROM app.prov_tenants() WHERE out_id = $1",
          [id],
        )
      ).rows[0]?.out_awaiting_first_admin;
    expect(await awaiting(fresh)).toBe(true);
    expect(await awaiting(seed.A.tenantId)).toBe(false);
    await superuser.query(
      "UPDATE app.memberships SET status = 'active', invitation_id = NULL, invited_until = NULL WHERE tenant_id = $1",
      [fresh],
    );
    expect(await awaiting(fresh)).toBe(false);
  });
});

describe("prov_invite_tenant_admin", () => {
  it("invites, then renews, and records both on the tenant chain as system", async () => {
    const fresh = await newTenant(true);
    const requestId = rid();
    const first = await invite(fresh, seed.persons.spare, {
      requestId,
      platformSeq: 41,
      reason: "First admin left before signing in",
    });
    expect(first.rows[0]?.out_outcome).toBe("invited");
    const second = await invite(fresh, seed.persons.spare, { platformSeq: 42 });
    expect(second.rows[0]).toEqual({
      out_membership_id: first.rows[0]?.out_membership_id,
      out_outcome: "renewed",
    });

    const grants = await superuser.query(
      "SELECT role, site_id FROM app.role_grants WHERE tenant_id = $1 AND person_id = $2",
      [fresh, seed.persons.spare],
    );
    expect(grants.rows).toEqual([{ role: "tenant_admin", site_id: null }]);

    const rows = await superuser.query<{
      action: string;
      actor_kind: string;
      actor_id: string | null;
      request_id: string;
      reason: string | null;
      details: Record<string, string>;
    }>(
      `SELECT action, actor_kind, actor_id, request_id, reason, details FROM app.audit_events
       WHERE tenant_id = $1 AND action <> 'audit.chain.opened' ORDER BY seq`,
      [fresh],
    );
    expect(rows.rows.map((r) => [r.action, r.actor_kind, r.actor_id])).toEqual([
      ["users.tenant_admin.platform_invited", "system", null],
      ["users.role_grant.granted", "system", null],
      ["users.tenant_admin.platform_invited", "system", null],
    ]);
    expect(rows.rows[0]).toMatchObject({
      request_id: requestId,
      reason: "First admin left before signing in",
      details: { person_id: seed.persons.spare, platform_seq: "41", outcome: "invited" },
    });
    expect(rows.rows[2]).toMatchObject({
      reason: null,
      details: { platform_seq: "42", outcome: "renewed" },
    });
  });

  it("refuses an active member and writes nothing", async () => {
    const before = await head(seed.A.tenantId);
    await expectHint(invite(seed.A.tenantId, seed.persons.p2), "humanagi:member-exists");
    expect(await head(seed.A.tenantId)).toEqual(before);
    const grants = await superuser.query(
      "SELECT 1 FROM app.role_grants WHERE tenant_id = $1 AND person_id = $2 AND role = 'tenant_admin'",
      [seed.A.tenantId, seed.persons.p2],
    );
    expect(grants.rows).toEqual([]);
  });

  it("writes nothing under another tenant", async () => {
    const fresh = await newTenant(true);
    const before = await head(seed.B.tenantId);
    const person = await seedPerson(platform, "Invitee (synthetic)");
    await invite(fresh, person);
    expect(await head(seed.B.tenantId)).toEqual(before);
    const elsewhere = await superuser.query(
      "SELECT 1 FROM app.memberships WHERE person_id = $1 AND tenant_id <> $2",
      [person, fresh],
    );
    expect(elsewhere.rows).toEqual([]);
  });
});

describe("prov_platform_audit_append", () => {
  const append = (action: string, actorKind: string, actorId: string | null) =>
    prov.query(
      "SELECT out_seq FROM app.prov_platform_audit_append($1, 'done', NULL, 'tenant', NULL, NULL, '{}', $2, $3, $4)",
      [action, actorKind, actorId, rid()],
    );

  it("refuses an action outside its list", async () => {
    await expectHint(
      append("platform.super_admin.granted", "system", null),
      "humanagi:audit-refused",
    );
  });

  it("refuses the support actor", async () => {
    await expectHint(
      append("platform.tenant.created", "support", seed.persons.p1),
      "humanagi:audit-refused",
    );
  });

  it("refuses a person without a platform grant", async () => {
    await expectHint(
      append("platform.tenant.created", "person", seed.persons.p1),
      "humanagi:audit-refused",
    );
  });

  it("accepts the system and a person with a platform grant", async () => {
    await superuser.query(
      "INSERT INTO app.platform_grants (person_id, role) VALUES ($1, 'super_admin')",
      [seed.persons.spare],
    );
    await append("platform.tenant.created", "system", null);
    await append("platform.tenant.created", "person", seed.persons.spare);
    const rows = await superuser.query<{ actor_kind: string; actor_id: string | null }>(
      "SELECT actor_kind, actor_id FROM app.platform_audit_events WHERE action = 'platform.tenant.created' ORDER BY seq",
    );
    expect(rows.rows).toEqual([
      { actor_kind: "system", actor_id: null },
      { actor_kind: "person", actor_id: seed.persons.spare },
    ]);
  });
});
