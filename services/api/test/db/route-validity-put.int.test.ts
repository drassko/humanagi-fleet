// Synthetic test data (CLAUDE.md §5.2): tenants, people, sites, the route and its version; the
// map rows come from the real reduced fixture of site C (seedMapSite).
/**
 * F-17a's definer function app.route_validity_put against the real database (F-03 rule:
 * every definer has its own test, with a cross-tenant case): it stores an answer once, only
 * for the caller's tenant's route version and a map version on the same site; a stored
 * needs_replan answer is audited once as the system, the request's actor is restored for
 * what the transaction writes next, and one site.route.changed is published.
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db, type Query } from "../../src/db/index.js";
import { VALIDITY_EXEMPT } from "../../src/db/routes.js";
import { resetTenantTables, seedTwoTenants, type Seeded } from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";
import { seedMapSite, seedRoutableSite } from "./support/maps.js";

let superuser: pg.Client;
let platform: pg.Client;
let listener: pg.Client;
let db: Db;
let seed: Seeded;
let routeId: string;
let routeVersionId: string;
let mapVersionId: string;
let otherSiteVersionId: string;
const notices: Record<string, unknown>[] = [];

const PUT = "SELECT app.route_validity_put($1, $2, 1, $3, $4, '[]', 0) AS inserted";
const REASONS = JSON.stringify([{ code: "hop_missing", leg: 0, a: 0, b: 1 }]);

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  listener = await connect("postgres");
  await listener.query("LISTEN hf_live_site");
  listener.on("notification", (n) => {
    if (n.payload !== undefined) notices.push(JSON.parse(n.payload) as Record<string, unknown>);
  });
  db = createDb(dbConfig("humanagi_api"));
});

afterAll(async () => {
  await db.close();
  await listener.end();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
  const tenantId = seed.A.tenantId;
  const person = seed.persons.p1;
  const site = await seedRoutableSite(superuser, db, tenantId, person);
  const other = await seedMapSite(superuser, db, tenantId, person);
  const version = async (siteId: string): Promise<string> =>
    (
      await superuser.query<{ id: string }>(
        "SELECT id FROM app.map_versions WHERE site_id = $1 ORDER BY number DESC LIMIT 1",
        [siteId],
      )
    ).rows[0]?.id ?? "";
  mapVersionId = await version(site.siteId);
  otherSiteVersionId = await version(other.siteId);
  routeId = randomUUID();
  routeVersionId = randomUUID();
  await superuser.query(
    `INSERT INTO app.routes (id, tenant_id, site_id, name, latest_version, created_by)
     VALUES ($1, $2, $3, 'Seed round', 1, $4)`,
    [routeId, tenantId, site.siteId, person],
  );
  await superuser.query(
    `INSERT INTO app.route_versions (id, tenant_id, route_id, number, map_version_id, engine_version,
       robot_model, start_node, end_node, stops, legs, length_m, time_s, published_by)
     VALUES ($1, $2, $3, 1, $4, 1, 'GO2-W', 0, 0, '[]', '[]', 0, 0, $5)`,
    [routeVersionId, tenantId, routeId, mapVersionId, person],
  );
  notices.length = 0;
});

function asPerson<T>(
  tenantId: string,
  requestId: string,
  fn: (q: Query) => Promise<T>,
): Promise<T> {
  return db.tx(
    { tenantId, requestId, personId: seed.persons.p1, actor: { kind: "person" } },
    fn,
    VALIDITY_EXEMPT,
  );
}

const put = (q: Query, mapVersion: string, state: string, reasons = "[]") =>
  q.query<{ inserted: boolean }>(PUT, [routeVersionId, mapVersion, state, reasons]);

const stored = async (): Promise<number> =>
  (
    await superuser.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.route_validity WHERE route_version_id = $1",
      [routeVersionId],
    )
  ).rows[0]?.n ?? 0;

describe("app.route_validity_put", () => {
  it("refuses another tenant's route version, and stores nothing", async () => {
    await expectSqlState(
      asPerson(seed.B.tenantId, `test-${randomUUID()}`, (q) => put(q, mapVersionId, "valid")),
      "P0002",
    );
    expect(await stored()).toBe(0);
  });

  it("refuses a map version on another site", async () => {
    await expectSqlState(
      asPerson(seed.A.tenantId, `test-${randomUUID()}`, (q) => put(q, otherSiteVersionId, "valid")),
      "P0002",
    );
    expect(await stored()).toBe(0);
  });

  it("stores an answer once: a second put inserts nothing and keeps the first", async () => {
    const first = await asPerson(seed.A.tenantId, `test-${randomUUID()}`, (q) =>
      put(q, mapVersionId, "valid"),
    );
    expect(first).toEqual([{ inserted: true }]);
    const second = await asPerson(seed.A.tenantId, `test-${randomUUID()}`, (q) =>
      put(q, mapVersionId, "needs_replan", REASONS),
    );
    expect(second).toEqual([{ inserted: false }]);
    const row = await superuser.query<{ state: string }>(
      "SELECT state FROM app.route_validity WHERE route_version_id = $1",
      [routeVersionId],
    );
    expect(row.rows).toEqual([{ state: "valid" }]);
    expect(notices).toEqual([]);
  });

  it("audits a needs_replan answer once as the system and restores the request's actor", async () => {
    const requestId = `test-${randomUUID()}`;
    const after = await asPerson(seed.A.tenantId, requestId, async (q) => {
      await put(q, mapVersionId, "needs_replan", REASONS);
      return q.query<{ kind: string; person: string; request: string }>(
        `SELECT current_setting('app.actor_kind', true) AS kind,
                current_setting('app.person_id', true) AS person,
                current_setting('app.request_id', true) AS request`,
      );
    });
    expect(after).toEqual([{ kind: "person", person: seed.persons.p1, request: requestId }]);
    const audits = await superuser.query<{ actor_kind: string; request_id: string }>(
      `SELECT actor_kind, request_id FROM app.audit_events
       WHERE action = 'routes.validity.flagged' AND target_id = $1`,
      [routeId],
    );
    expect(audits.rows).toEqual([{ actor_kind: "system", request_id: requestId }]);
    await expect
      .poll(() => notices.filter((n) => n["type"] === "site.route.changed").length)
      .toBe(1);
    expect(notices[0]).toMatchObject({ tenantId: seed.A.tenantId, routeId });
  });
});
