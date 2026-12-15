// Synthetic test data: not real people, tenants or sites (CLAUDE.md §5.2).
/**
 * The sites routes over the in-memory database (F-31, plan item 9): the
 * capability and second-factor checks, the SQL each route sends, the audit
 * entries, and the mapping of database refusals to problem types. The same
 * routes against PostgreSQL are in test/users/sites.int.test.ts.
 */
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuditEntry } from "../db/index.js";
import { PROBLEM_TYPES } from "../plugins/problem.js";
import { buildServer } from "../server.js";
import { FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";
import { isIanaTimezone } from "./sites.js";

const SITE_A = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const SITE_B = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";
const NOW = new Date("2026-12-16T10:00:00Z");

let app: FastifyInstance;
let db: FakeDb;
let tenantId: string;
let sql: { text: string; params: unknown[] }[];
let answer: (text: string, params: unknown[]) => object[] | undefined;

const siteRow = (id: string, name: string) => ({
  id,
  name,
  timezone: "Europe/Skopje",
  address: null,
  updated_at: NOW,
});

beforeEach(async () => {
  db = new FakeDb();
  db.audits = [];
  sql = [];
  answer = () => undefined;
  db.onQuery = (text, params) => {
    if (text.includes("app.current_grants()")) return undefined;
    sql.push({ text, params });
    return answer(text, params);
  };
  tenantId = db.addTenant("Tenant (synthetic)").tenantId;
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    now: () => NOW,
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

const admin = (stepUp = true) =>
  fakeTenantSession(db, {
    tenantId,
    grants: [{ role: "tenant_admin", siteId: null }],
    stepUpAt: stepUp ? NOW : null,
    now: NOW,
  }).headers;
const managerOfA = () =>
  fakeTenantSession(db, { tenantId, grants: [{ role: "site_manager", siteId: SITE_A }], now: NOW })
    .headers;

describe("GET /v1/sites", () => {
  it("lists every site for an all-sites grant, and pages by name", async () => {
    answer = () => [siteRow(SITE_A, "Alpha"), siteRow(SITE_B, "Beta")];
    const res = await app.inject({ method: "GET", url: "/v1/sites?limit=1", headers: admin() });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ items: { id: string; updatedAt: string }[]; nextCursor: string }>();
    expect(body.items).toEqual([
      {
        id: SITE_A,
        name: "Alpha",
        timezone: "Europe/Skopje",
        address: null,
        updatedAt: NOW.toISOString(),
      },
    ]);
    expect(body.nextCursor).not.toBeNull();
    expect(sql[0]?.params[0]).toBeNull();
    expect(sql[0]?.params[3]).toBe(2);

    // The cursor carries the last row's name and ID into the next query.
    await app.inject({
      method: "GET",
      url: `/v1/sites?cursor=${body.nextCursor}`,
      headers: admin(),
    });
    expect(sql[1]?.params.slice(1, 3)).toEqual(["Alpha", SITE_A]);
  });

  it("limits a site manager to the sites of their grants", async () => {
    answer = () => [siteRow(SITE_A, "Alpha")];
    const res = await app.inject({ method: "GET", url: "/v1/sites", headers: managerOfA() });
    expect(res.statusCode).toBe(200);
    expect(sql[0]?.params[0]).toEqual([SITE_A]);
  });

  it("refuses an unreadable cursor", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/sites?cursor=xyz", headers: admin() });
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /v1/sites", () => {
  const body = { name: "Plant North", timezone: "Europe/Skopje" };

  it("creates a site for a tenant admin with a fresh second factor, audited", async () => {
    answer = () => [siteRow(SITE_A, "Plant North")];
    const res = await app.inject({
      method: "POST",
      url: "/v1/sites",
      headers: admin(),
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ id: SITE_A, name: "Plant North" });
    expect(db.audits).toEqual<AuditEntry[]>([
      {
        action: "sites.site.created",
        target: { kind: "site", id: SITE_A },
        details: { site_id: SITE_A },
      },
    ]);
  });

  it("needs the second factor, and refuses a site manager", async () => {
    const stale = await app.inject({
      method: "POST",
      url: "/v1/sites",
      headers: admin(false),
      payload: body,
    });
    expect(stale.json()).toMatchObject({ type: PROBLEM_TYPES["step-up-required"].type });
    const manager = await app.inject({
      method: "POST",
      url: "/v1/sites",
      headers: managerOfA(),
      payload: body,
    });
    expect(manager.statusCode).toBe(403);
    expect(sql).toEqual([]);
  });

  it("refuses a time zone that is not IANA, and a taken name", async () => {
    const bad = await app.inject({
      method: "POST",
      url: "/v1/sites",
      headers: admin(),
      payload: { name: "X", timezone: "Mars/Olympus" },
    });
    expect(bad.statusCode).toBe(400);
    answer = () => {
      throw Object.assign(new Error("duplicate"), { code: "23505" });
    };
    const taken = await app.inject({
      method: "POST",
      url: "/v1/sites",
      headers: admin(),
      payload: body,
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ type: PROBLEM_TYPES["name-taken"].type });
  });
});

describe("PATCH /v1/sites/:siteId", () => {
  it("lets a site manager edit their own site, not another", async () => {
    answer = () => [siteRow(SITE_A, "Renamed")];
    const own = await app.inject({
      method: "PATCH",
      url: `/v1/sites/${SITE_A}`,
      headers: managerOfA(),
      payload: { name: "Renamed" },
    });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ name: "Renamed" });
    expect(db.audits?.[0]).toMatchObject({ action: "sites.site.updated" });

    const other = await app.inject({
      method: "PATCH",
      url: `/v1/sites/${SITE_B}`,
      headers: managerOfA(),
      payload: { name: "Nope" },
    });
    expect(other.statusCode).toBe(403);
  });

  it("refuses an empty body and answers 404 for an unknown site", async () => {
    const empty = await app.inject({
      method: "PATCH",
      url: `/v1/sites/${SITE_A}`,
      headers: admin(),
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
    answer = () => [];
    const missing = await app.inject({
      method: "PATCH",
      url: `/v1/sites/${SITE_A}`,
      headers: admin(),
      payload: { address: null },
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe("DELETE /v1/sites/:siteId", () => {
  it("deletes an empty site, audited", async () => {
    answer = () => [{ id: SITE_A }];
    const res = await app.inject({
      method: "DELETE",
      url: `/v1/sites/${SITE_A}`,
      headers: admin(),
    });
    expect(res.statusCode).toBe(204);
    expect(db.audits?.[0]).toMatchObject({ action: "sites.site.deleted" });
  });

  it("answers site-in-use when grants point at the site", async () => {
    answer = () => {
      throw Object.assign(new Error("fk"), { code: "23503" });
    };
    const res = await app.inject({
      method: "DELETE",
      url: `/v1/sites/${SITE_A}`,
      headers: admin(),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["site-in-use"].type });
  });
});

describe("isIanaTimezone", () => {
  it("accepts IANA zones and UTC only", () => {
    expect(isIanaTimezone("Europe/Skopje")).toBe(true);
    expect(isIanaTimezone("UTC")).toBe(true);
    expect(isIanaTimezone("CET+1")).toBe(false);
  });
});
