// The F-04 identity functions (design docs/designs/F-04-keycloak-login.md,
// Technical Plan §6; plan item 6): what each returns, who may call it, that it
// touches nothing else (the recorded ADR-0037 T2 relaxation), and the platform
// transaction's commit check. Synthetic data only.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runOutsideEffect } from "../../src/audit/outside-effect.js";
import { createDb, type Db } from "../../src/db/index.js";
import { AuditMissing } from "../../src/db/errors.js";
import { createPlatformDb, insertPlatformGrant, type PlatformDb } from "../../src/db/platform.js";
import { createLogger } from "@humanagi/shared";
import {
  resetTenantTables,
  seedPerson,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";

let superuser: pg.Client;
let platform: pg.Client;
let api: pg.Client;
let db: Db;
let platformDb: PlatformDb;
let seed: Seeded;

const T0 = new Date("2026-12-14T10:00:00Z");
const at = (s: number) => new Date(T0.getTime() + s * 1000);
const hash = (): Buffer => randomBytes(32);
const PCTX = () => ({ requestId: `cli:test:${randomUUID()}`, actor: { kind: "system" } as const });

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  api = await connect("humanagi_api");
  db = createDb(dbConfig("humanagi_api"));
  platformDb = createPlatformDb(dbConfig("humanagi_platform"));
});

afterAll(async () => {
  await platformDb.close();
  await db.close();
  await api.end();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
});

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const r = await superuser.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM (${sql}) x`,
    params,
  );
  return Number(r.rows[0]?.n ?? "0");
}

describe("app.upsert_person and app.person_code_used", () => {
  it("inserts a person, then refreshes name and email by subject, returning the code expiry", async () => {
    const first = await db.upsertPerson("sub-1", "Ana Test", "ana@example.test");
    const again = await db.upsertPerson("sub-1", "Ana T.", null);
    expect(again.personId).toBe(first.personId);
    const row = await superuser.query<{ display_name: string; email: string | null }>(
      "SELECT display_name, email FROM app.persons WHERE id = $1",
      [first.personId],
    );
    expect(row.rows[0]).toEqual({ display_name: "Ana T.", email: null });
    expect(again.codeExpiresAt).toBeNull();
  });

  it("returns a pending code expiry, and person_code_used clears it", async () => {
    const { personId } = await db.upsertPerson("sub-2", "Bo Test", null);
    await superuser.query("UPDATE app.persons SET code_expires_at = $2 WHERE id = $1", [
      personId,
      at(3600),
    ]);
    expect((await db.upsertPerson("sub-2", "Bo Test", null)).codeExpiresAt).toEqual(at(3600));
    await db.personCodeUsed(personId);
    expect((await db.upsertPerson("sub-2", "Bo Test", null)).codeExpiresAt).toBeNull();
  });

  it("changes no other person", async () => {
    const before = await count("SELECT * FROM app.persons WHERE code_expires_at IS NULL");
    const { personId } = await db.upsertPerson("sub-3", "Cy Test", null);
    await db.personCodeUsed(personId);
    expect(await count("SELECT * FROM app.persons WHERE code_expires_at IS NULL")).toBe(before + 1);
  });
});

describe("app.tenant_summary and app.platform_grant_of", () => {
  it("returns the tenant's name and status, or nothing", async () => {
    expect(await db.tenantSummary(seed.A.tenantId)).toEqual({
      name: expect.any(String) as string,
      status: "active",
    });
    expect(await db.tenantSummary(randomUUID())).toBeNull();
  });

  it("reports the super admin grant only for its holder", async () => {
    await superuser.query(
      "INSERT INTO app.platform_grants (person_id, role) VALUES ($1, 'super_admin')",
      [seed.persons.spare],
    );
    expect(await db.platformGrantOf(seed.persons.spare)).toBe(true);
    expect(await db.platformGrantOf(seed.persons.p1)).toBe(false);
  });
});

describe("sessions", () => {
  const newSession = (personId: string, idHash = hash()) => ({
    idHash,
    personId,
    authority: "tenant" as const,
    tenantId: seed.A.tenantId,
    orgAlias: "tenant-a",
    kcSid: "kc-sid",
    stepUpAt: null,
    now: T0,
    expiresAt: at(36000),
  });

  it("creates, reads, touches and deletes a session, with the caller's clock", async () => {
    const s = newSession(seed.persons.p1);
    await db.sessionCreate(s);
    expect(await db.sessionGet(s.idHash)).toMatchObject({
      personId: seed.persons.p1,
      authority: "tenant",
      tenantId: seed.A.tenantId,
      orgAlias: "tenant-a",
      createdAt: T0,
      lastActiveAt: T0,
      expiresAt: at(36000),
    });
    await db.sessionTouch(s.idHash, at(120));
    expect((await db.sessionGet(s.idHash))?.lastActiveAt).toEqual(at(120));
    await db.sessionDelete(s.idHash);
    expect(await db.sessionGet(s.idHash)).toBeNull();
  });

  it("refuses a tenant session without a tenant, and a platform session with one", async () => {
    await expectSqlState(
      db.sessionCreate({ ...newSession(seed.persons.p1), tenantId: null }),
      "23514",
    );
    await expectSqlState(
      db.sessionCreate({ ...newSession(seed.persons.p1), authority: "platform" }),
      "23514",
    );
  });

  it("sweeps sessions past their maximum or idle time, and only those", async () => {
    const live = newSession(seed.persons.p1);
    const idle = newSession(seed.persons.p2);
    const old = { ...newSession(seed.persons.p1), expiresAt: at(10) };
    for (const s of [live, idle, old]) await db.sessionCreate(s);
    await db.sessionTouch(live.idHash, at(1700));
    expect(await db.sessionSweep(at(1800), 1800)).toBe(2);
    expect(await db.sessionGet(live.idHash)).not.toBeNull();
  });

  it("session_delete_by_person ends every session of one person, as the platform role", async () => {
    for (const s of [
      newSession(seed.persons.p1),
      newSession(seed.persons.p1),
      newSession(seed.persons.p2),
    ])
      await db.sessionCreate(s);
    const r = await platform.query<{ n: number }>("SELECT app.session_delete_by_person($1) AS n", [
      seed.persons.p1,
    ]);
    expect(r.rows[0]?.n).toBe(2);
    expect(await count("SELECT * FROM app.console_sessions")).toBe(1);
  });

  it("is reachable only through the functions: no runtime role reads the table", async () => {
    await expectSqlState(api.query("SELECT * FROM app.console_sessions"), "42501");
    await expectSqlState(platform.query("SELECT * FROM app.console_sessions"), "42501");
    await expectSqlState(
      api.query("SELECT app.session_delete_by_person($1)", [seed.persons.p1]),
      "42501",
    );
  });
});

describe("settings", () => {
  it("reads and writes the settings of the session's person, never another's", async () => {
    const idHash = hash();
    await db.sessionCreate({
      idHash,
      personId: seed.persons.p1,
      authority: "tenant",
      tenantId: seed.A.tenantId,
      orgAlias: "tenant-a",
      kcSid: "kc",
      stepUpAt: null,
      now: T0,
      expiresAt: at(3600),
    });
    expect(await db.settingsGet(idHash)).toBeNull();
    await db.settingsPut(idHash, { theme: "light", navCollapsed: true }, T0);
    expect(await db.settingsGet(idHash)).toEqual({ theme: "light", navCollapsed: true });
    expect(
      await count("SELECT * FROM app.person_settings WHERE person_id = $1", [seed.persons.p1]),
    ).toBe(1);
    expect(await count("SELECT * FROM app.person_settings")).toBe(1);
  });

  it("app.session_person answers the session's person only, found by the session", async () => {
    const idHash = hash();
    await db.sessionCreate({
      idHash,
      personId: seed.persons.p2,
      authority: "tenant",
      tenantId: seed.A.tenantId,
      orgAlias: "tenant-a",
      kcSid: "kc",
      stepUpAt: null,
      now: T0,
      expiresAt: at(3600),
    });
    expect(await db.sessionPerson(idHash)).toEqual({
      id: seed.persons.p2,
      name: "Person Two (synthetic)",
      email: null,
    });
    expect(await db.sessionPerson(hash())).toBeNull();
  });

  it("refuses a write without a session", async () => {
    await expectSqlState(
      db.settingsPut(hash(), { theme: "dark", navCollapsed: false }, T0),
      "P0001",
    );
  });
});

describe("app.provision_tenant_admin", () => {
  it("writes the active membership and the tenant_admin grant once, with their audit rows", async () => {
    const person = await seedPerson(platform, "First Admin");
    const req = `cli:tenant:create:${randomUUID()}`;
    for (let i = 0; i < 2; i += 1)
      await platform.query("SELECT app.provision_tenant_admin($1, $2, $3)", [
        seed.B.tenantId,
        person,
        req,
      ]);
    expect(
      await count("SELECT * FROM app.memberships WHERE person_id = $1 AND status = 'active'", [
        person,
      ]),
    ).toBe(1);
    expect(
      await count("SELECT * FROM app.role_grants WHERE person_id = $1 AND role = 'tenant_admin'", [
        person,
      ]),
    ).toBe(1);
    const audit = await superuser.query<{ action: string; actor_kind: string; request_id: string }>(
      `SELECT action, actor_kind, request_id FROM app.audit_events
       WHERE tenant_id = $1 AND action IN ('users.membership.created', 'users.role_grant.granted') ORDER BY seq`,
      [seed.B.tenantId],
    );
    expect(audit.rows).toEqual([
      { action: "users.membership.created", actor_kind: "system", request_id: req },
      { action: "users.role_grant.granted", actor_kind: "system", request_id: req },
    ]);
  });

  it("leaves the platform role unable to read tenant tables", async () => {
    await expectSqlState(platform.query("SELECT * FROM app.memberships"), "42501");
    await expectSqlState(platform.query("SELECT * FROM app.role_grants"), "42501");
  });
});

describe("platformDb.platformTx", () => {
  it("refuses a write without a queued platform entry", async () => {
    await expect(
      platformDb.platformTx(PCTX(), (q) => insertPlatformGrant(q, seed.persons.spare)),
    ).rejects.toBeInstanceOf(AuditMissing);
    expect(await count("SELECT * FROM app.platform_grants")).toBe(0);
  });

  it("commits a write with its entry, appended to the platform chain as system", async () => {
    const pctx = PCTX();
    await platformDb.platformTx(pctx, async (q) => {
      await insertPlatformGrant(q, seed.persons.spare);
      q.audit({
        action: "platform.super_admin.granted",
        target: { kind: "person", id: seed.persons.spare },
        details: { command: "platform:create-super-admin", person_id: seed.persons.spare },
      });
    });
    const row = await superuser.query<{
      actor_kind: string;
      actor_id: string | null;
      request_id: string;
    }>(
      "SELECT actor_kind, actor_id, request_id FROM app.platform_audit_events WHERE action = 'platform.super_admin.granted'",
    );
    expect(row.rows).toEqual([
      { actor_kind: "system", actor_id: null, request_id: pctx.requestId },
    ]);
  });

  it("runs runOutsideEffect with intent and outcome rows on the platform chain", async () => {
    const result = await runOutsideEffect(
      (fn) => platformDb.platformTx(PCTX(), fn),
      {
        action: "platform.super_admin.invited",
        target: { kind: "person" },
        details: { command: "platform:create-super-admin" },
      },
      () => Promise.resolve(),
      () => Promise.resolve("created"),
      createLogger("api-test"),
    );
    expect(result).toBe("created");
    const stages = await superuser.query<{ stage: string }>(
      "SELECT stage FROM app.platform_audit_events WHERE action = 'platform.super_admin.invited' ORDER BY seq",
    );
    expect(stages.rows.map((r) => r.stage)).toEqual(["requested", "succeeded"]);
  });

  it("refuses a request ID that is empty", async () => {
    await expect(
      platformDb.platformTx({ requestId: "", actor: { kind: "system" } }, () => Promise.resolve()),
    ).rejects.toThrow("Request ID missing");
  });

  // F-39 (plan item 9): the person actor and the provisioning append.
  it("appends a person actor with its ID", async () => {
    const pctx = {
      requestId: `api:test:${randomUUID()}`,
      actor: { kind: "person", id: seed.persons.spare } as const,
    };
    await platformDb.platformTx(pctx, async (q) => {
      await insertPlatformGrant(q, seed.persons.spare);
      q.audit({
        action: "platform.super_admin.granted",
        target: { kind: "person", id: seed.persons.spare },
        details: { command: "platform:create-super-admin", person_id: seed.persons.spare },
      });
    });
    const row = await superuser.query<{ actor_kind: string; actor_id: string | null }>(
      "SELECT actor_kind, actor_id FROM app.platform_audit_events WHERE action = 'platform.super_admin.granted'",
    );
    expect(row.rows).toEqual([{ actor_kind: "person", actor_id: seed.persons.spare }]);
  });

  it("refuses a person actor whose ID is not a UUID before it begins", async () => {
    let ran = false;
    await expect(
      platformDb.platformTx(
        { requestId: `api:test:${randomUUID()}`, actor: { kind: "person", id: "not-a-uuid" } },
        () => {
          ran = true;
          return Promise.resolve();
        },
      ),
    ).rejects.toThrow("Platform actor invalid");
    expect(ran).toBe(false);
  });

  it("fails the commit when the provisioning append is given an action outside its list", async () => {
    const provisioning = createPlatformDb(dbConfig("humanagi_provisioner"), {
      append: "provisioning",
    });
    try {
      await expect(
        provisioning.platformTx(PCTX(), (q) => {
          q.audit({
            action: "platform.super_admin.granted",
            target: { kind: "person", id: seed.persons.spare },
            details: { command: "platform:create-super-admin", person_id: seed.persons.spare },
          });
          return Promise.resolve();
        }),
      ).rejects.toThrow();
      expect(
        await count(
          "SELECT * FROM app.platform_audit_events WHERE action = 'platform.super_admin.granted'",
        ),
      ).toBe(0);
    } finally {
      await provisioning.close();
    }
  });
});
