// The background-job tenant helper (F-03; F-20 runs every job through it):
// a job reads only its own tenant's rows.
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import { withJobTenant } from "../../src/db/jobs.js";
import { resetTenantTables, seedTwoTenants, type Seeded } from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "./support/connections.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"));
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
});

afterAll(async () => {
  await db.close();
  await platform.end();
  await superuser.end();
});

const sitesOf = (tenantId: string) =>
  withJobTenant(db, { id: `job-${tenantId}`, data: { tenant_id: tenantId } }, (q) =>
    q.query<{ id: string; tenant_id: string }>("SELECT id, tenant_id FROM app.sites ORDER BY name"),
  );

it("a job for tenant A reads only A's sites", async () => {
  const rows = await sitesOf(seed.A.tenantId);
  expect(rows.map((r) => r.id)).toEqual(seed.A.siteIds);
});

it("a job for tenant B reads only B's sites", async () => {
  const rows = await sitesOf(seed.B.tenantId);
  expect(rows.map((r) => r.id)).toEqual(seed.B.siteIds);
});

it("the job's ID is the transaction's request ID", async () => {
  const rows = await withJobTenant(
    db,
    { id: "job-request-id", data: { tenant_id: seed.A.tenantId } },
    (q) =>
      q.query<{ request_id: string }>("SELECT current_setting('app.request_id') AS request_id"),
  );
  expect(rows).toEqual([{ request_id: "job-request-id" }]);
});

it("a job acts as the system, never as a person (F-05)", async () => {
  const rows = await withJobTenant(
    db,
    { id: "job-actor", data: { tenant_id: seed.A.tenantId } },
    (q) =>
      q.query<{ kind: string; id: string }>(
        "SELECT current_setting('app.actor_kind') AS kind, current_setting('app.actor_id') AS id",
      ),
  );
  expect(rows).toEqual([{ kind: "system", id: "" }]);
});
