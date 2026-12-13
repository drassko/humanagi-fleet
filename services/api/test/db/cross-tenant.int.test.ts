// Cross-tenant isolation (F-03, CUJ 3): under tenant A's context, no select,
// insert, update or delete reaches tenant B's rows, for every tenant table.
// The table list comes from the catalog, so a new tenant table is covered
// without editing this file (it fails until it has a row builder).
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db, type Query } from "../../src/db/index.js";
import {
  newRequestId,
  resetTenantTables,
  rowBuilders,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState, tenantTables } from "./support/connections.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let seed: Seeded;

// The tenant tables, read from the catalog before the tests are defined.
const catalog = await connect("postgres");
const tables = await tenantTables(catalog);
await catalog.end();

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

/** One row ID of `table` that belongs to `tenantId`, read as the superuser. */
async function rowOf(table: string, tenantId: string): Promise<string> {
  const result = await superuser.query<{ id: string }>(
    `SELECT id FROM app.${table} WHERE tenant_id = $1 LIMIT 1`,
    [tenantId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`No ${table} row for tenant ${tenantId}`);
  return row.id;
}

function underA<T>(fn: (q: Query) => Promise<T>): Promise<T> {
  return db.tx({ tenantId: seed.A.tenantId, requestId: newRequestId() }, fn);
}

describe("tenant tables", () => {
  it("are found in the catalog", () => {
    expect(tables).toEqual(expect.arrayContaining(["memberships", "role_grants", "sites"]));
  });

  it("each have a row builder", () => {
    for (const table of tables) {
      expect(rowBuilders[table], `add a builder for ${table}`).toBeDefined();
    }
  });
});

describe.each(tables)("under tenant A's context: %s", (table) => {
  it("selecting B's row by ID returns nothing", async () => {
    const idB = await rowOf(table, seed.B.tenantId);
    const rows = await underA((q) => q.query(`SELECT id FROM app.${table} WHERE id = $1`, [idB]));
    expect(rows).toEqual([]);
  });

  it("a bulk select returns only A's rows", async () => {
    const rows = await underA((q) =>
      q.query<{ tenant_id: string }>(`SELECT tenant_id FROM app.${table}`),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.tenant_id))).toEqual(new Set([seed.A.tenantId]));
  });

  it("inserting a row with B's tenant_id is refused", async () => {
    const builder = rowBuilders[table];
    if (!builder) throw new Error(`add a builder for ${table}`);
    const { sql, params } = builder(seed, seed.B.tenantId);
    await expectSqlState(
      underA((q) => q.query(sql, params)),
      "42501",
    );
  });

  it("updating or deleting B's row affects no rows", async () => {
    const idB = await rowOf(table, seed.B.tenantId);
    const updated = await underA((q) =>
      q.query(`UPDATE app.${table} SET tenant_id = tenant_id WHERE id = $1 RETURNING id`, [idB]),
    );
    const deleted = await underA((q) =>
      q.query(`DELETE FROM app.${table} WHERE id = $1 RETURNING id`, [idB]),
    );
    expect(updated).toEqual([]);
    expect(deleted).toEqual([]);
    expect(await rowOf(table, seed.B.tenantId)).toBe(idB);
  });

  it("moving A's row to B is refused", async () => {
    const idA = await rowOf(table, seed.A.tenantId);
    await expectSqlState(
      underA((q) =>
        q.query(`UPDATE app.${table} SET tenant_id = $1 WHERE id = $2`, [seed.B.tenantId, idA]),
      ),
      "42501",
    );
  });
});

describe("constraints under tenant A's context", () => {
  it("a grant for a person without a membership in A fails the foreign key", async () => {
    await expectSqlState(
      underA((q) =>
        q.query(
          "INSERT INTO app.role_grants (tenant_id, person_id, role) VALUES ($1, $2, 'viewer')",
          [seed.A.tenantId, seed.persons.spare],
        ),
      ),
      "23503",
    );
  });

  it("a grant pointing at B's site fails the foreign key", async () => {
    await expectSqlState(
      underA((q) =>
        q.query(
          "INSERT INTO app.role_grants (tenant_id, person_id, role, site_id) VALUES ($1, $2, 'viewer', $3)",
          [seed.A.tenantId, seed.persons.p1, seed.B.siteIds[0]],
        ),
      ),
      "23503",
    );
  });

  it("a site-scoped tenant_admin grant fails the check", async () => {
    await expectSqlState(
      underA((q) =>
        q.query(
          "INSERT INTO app.role_grants (tenant_id, person_id, role, site_id) VALUES ($1, $2, 'tenant_admin', $3)",
          [seed.A.tenantId, seed.persons.p2, seed.A.siteIds[0]],
        ),
      ),
      "23514",
    );
  });

  it("the same grant cannot be stored twice", async () => {
    await expectSqlState(
      underA((q) =>
        q.query(
          "INSERT INTO app.role_grants (tenant_id, person_id, role) VALUES ($1, $2, 'tenant_admin')",
          [seed.A.tenantId, seed.persons.p1],
        ),
      ),
      "23505",
    );
  });

  it("deleting a membership removes that person's grants in A only", async () => {
    await underA((q) =>
      q.query("DELETE FROM app.memberships WHERE tenant_id = $1 AND person_id = $2", [
        seed.A.tenantId,
        seed.persons.p2,
      ]),
    );
    const grants = await superuser.query<{ tenant_id: string }>(
      "SELECT tenant_id FROM app.role_grants WHERE person_id = $1",
      [seed.persons.p2],
    );
    expect(grants.rows.map((r) => r.tenant_id)).toEqual([seed.B.tenantId]);
  });
});
