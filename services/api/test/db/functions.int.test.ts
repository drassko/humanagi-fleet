// The database functions (F-03, T2 and the authorisation lookup): what they
// return, who may call them, and that they never cross tenants.
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import {
  newRequestId,
  resetTenantTables,
  seedGrant,
  seedMembership,
  SEED,
  seedPerson,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";

const SYSTEM = { kind: "system" } as const;

let superuser: pg.Client;
let platform: pg.Client;
let api: pg.Client;
let db: Db;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  api = await connect("humanagi_api");
  db = createDb(dbConfig("humanagi_api"));
});

afterAll(async () => {
  await db.close();
  await api.end();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
});

describe("app.resolve_tenant", () => {
  it("returns the tenant and its status for a known organization", async () => {
    expect(await db.resolveTenant(seed.A.orgId)).toEqual({
      tenantId: seed.A.tenantId,
      status: "active",
    });
  });

  it("returns null for an unknown organization", async () => {
    expect(await db.resolveTenant("org-unknown")).toBeNull();
  });

  it("returns the status of a suspended tenant", async () => {
    await platform.query("UPDATE app.tenants SET status = 'suspended' WHERE id = $1", [
      seed.B.tenantId,
    ]);
    expect(await db.resolveTenant(seed.B.orgId)).toEqual({
      tenantId: seed.B.tenantId,
      status: "suspended",
    });
  });

  it("cannot be called by a role without EXECUTE", async () => {
    await expectSqlState(
      platform.query("SELECT * FROM app.resolve_tenant($1)", [seed.A.orgId]),
      "42501",
    );
  });

  it("ignores a temporary table named like its own", async () => {
    await api.query("BEGIN");
    try {
      await api.query(
        "CREATE TEMP TABLE tenants (id uuid, name text, keycloak_org_id text, status text) ON COMMIT DROP",
      );
      await api.query(
        "INSERT INTO pg_temp.tenants VALUES (gen_random_uuid(), 'fake', $1, 'active'), (gen_random_uuid(), 'fake', 'org-fake', 'active')",
        [seed.A.orgId],
      );
      const known = await api.query("SELECT tenant_id FROM app.resolve_tenant($1)", [seed.A.orgId]);
      const fake = await api.query("SELECT tenant_id FROM app.resolve_tenant('org-fake')");
      expect(known.rows).toEqual([{ tenant_id: seed.A.tenantId }]);
      expect(fake.rows).toEqual([]);
    } finally {
      await api.query("ROLLBACK");
    }
  });

  it("is the only way in: humanagi_api cannot read tenants or persons", async () => {
    await expectSqlState(api.query("SELECT * FROM app.tenants"), "42501");
    await expectSqlState(api.query("SELECT * FROM app.persons"), "42501");
  });
});

describe("app.current_grants", () => {
  const grantsOf = (tenantId: string, personId?: string) =>
    db.tx(
      {
        tenantId,
        requestId: newRequestId(),
        actor: { kind: "system" },
        ...(personId ? { personId } : {}),
      },
      (q) =>
        q.query<{ role: string; site_id: string | null }>(
          "SELECT role, site_id FROM app.current_grants() ORDER BY role",
        ),
    );

  it("returns an active member's grants in the current tenant", async () => {
    expect(await grantsOf(seed.A.tenantId, seed.persons.p2)).toEqual([
      { role: "operator", site_id: seed.A.siteIds[0] },
    ]);
  });

  it("returns nothing for an invited member", async () => {
    const invited = await seedPerson(platform, "Invited Person (synthetic)");
    await db.tx(
      { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: SYSTEM },
      async (q) => {
        await seedMembership(q, seed.A.tenantId, invited, "invited");
        await seedGrant(q, seed.A.tenantId, invited, "viewer");
      },
      SEED,
    );
    expect(await grantsOf(seed.A.tenantId, invited)).toEqual([]);
  });

  it("returns nothing for a suspended member", async () => {
    await db.tx(
      { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: SYSTEM },
      (q) =>
        q.query("UPDATE app.memberships SET status = 'suspended' WHERE person_id = $1", [
          seed.persons.p2,
        ]),
      SEED,
    );
    expect(await grantsOf(seed.A.tenantId, seed.persons.p2)).toEqual([]);
    // The suspension in A does not touch B.
    expect(await grantsOf(seed.B.tenantId, seed.persons.p2)).toEqual([
      { role: "operator", site_id: seed.B.siteIds[0] },
    ]);
  });

  it("never returns the same person's grants in another tenant", async () => {
    await db.tx(
      { tenantId: seed.B.tenantId, requestId: newRequestId(), actor: SYSTEM },
      (q) => seedGrant(q, seed.B.tenantId, seed.persons.p2, "analyst"),
      SEED,
    );
    const underA = await grantsOf(seed.A.tenantId, seed.persons.p2);
    expect(underA.map((g) => g.role)).toEqual(["operator"]);
    expect(underA.every((g) => g.site_id === null || g.site_id === seed.A.siteIds[0])).toBe(true);
  });

  it("raises 'person context not set' without a person", async () => {
    const err = await expectSqlState(grantsOf(seed.A.tenantId), "P0001");
    expect(err.message).toBe("person context not set");
    expect(err.hint).toBe("humanagi:person-context");
  });
});
