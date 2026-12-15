// Synthetic test data (CLAUDE.md §5.2): tenants and sites under example.test; not real data.
// The sites routes against PostgreSQL (F-31, plan item 10): create, edit and
// delete with real sessions, their refusals and audit rows.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROBLEM_TYPES } from "../../src/plugins/problem.js";
import { usersHarness, type TestTenant, type UsersHarness } from "./harness.js";

let h: UsersHarness;
let t: TestTenant;

beforeAll(async () => {
  h = await usersHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
  t = await h.tenant();
});

describe("sites", () => {
  it("a tenant admin creates, edits and deletes a site, each audited", async () => {
    const admin = await h.member(t, "tenant_admin");
    const headers = await h.headers(t, admin.personId, true);
    const created = await h.inject({
      method: "POST",
      url: "/v1/sites",
      headers,
      payload: { name: "Plant North", timezone: "Europe/Skopje", address: "Road 1" },
    });
    expect(created.statusCode).toBe(201);
    const site = created.json<{ id: string; name: string; address: string }>();
    expect(site).toMatchObject({ name: "Plant North", address: "Road 1" });

    const edited = await h.inject({
      method: "PATCH",
      url: `/v1/sites/${site.id}`,
      headers,
      payload: { name: "Plant North 2", address: null },
    });
    expect(edited.json()).toMatchObject({ name: "Plant North 2", address: null });

    const deleted = await h.inject({ method: "DELETE", url: `/v1/sites/${site.id}`, headers });
    expect(deleted.statusCode).toBe(204);

    for (const action of ["sites.site.created", "sites.site.updated", "sites.site.deleted"]) {
      expect(await h.audits(t.tenantId, action)).toEqual([
        { stage: "done", details: { site_id: site.id } },
      ]);
    }
  });

  it("refuses a duplicate name and deleting a site with grants", async () => {
    const admin = await h.member(t, "tenant_admin");
    const headers = await h.headers(t, admin.personId, true);
    const dup = await h.inject({
      method: "POST",
      url: "/v1/sites",
      headers,
      payload: { name: "Plant 1", timezone: "UTC" },
    });
    expect(dup.json()).toMatchObject({ type: PROBLEM_TYPES["name-taken"].type });

    await h.member(t, "operator", { siteId: t.siteIds[0] });
    const inUse = await h.inject({ method: "DELETE", url: `/v1/sites/${t.siteIds[0]}`, headers });
    expect(inUse.statusCode).toBe(409);
    expect(inUse.json()).toMatchObject({ type: PROBLEM_TYPES["site-in-use"].type });
  });

  it("a site manager edits their own site only, and lists only it", async () => {
    const manager = await h.member(t, "site_manager", { siteId: t.siteIds[0] });
    const headers = await h.headers(t, manager.personId);
    const own = await h.inject({
      method: "PATCH",
      url: `/v1/sites/${t.siteIds[0]}`,
      headers,
      payload: { timezone: "UTC" },
    });
    expect(own.statusCode).toBe(200);
    const other = await h.inject({
      method: "PATCH",
      url: `/v1/sites/${t.siteIds[1]}`,
      headers,
      payload: { timezone: "UTC" },
    });
    expect(other.statusCode).toBe(403);
    const list = await h.inject({ method: "GET", url: "/v1/sites", headers });
    expect(list.json<{ items: { id: string }[] }>().items.map((s) => s.id)).toEqual([t.siteIds[0]]);
  });

  it("never touches another tenant's sites", async () => {
    const other = await h.tenant();
    const admin = await h.member(t, "tenant_admin");
    const headers = await h.headers(t, admin.personId, true);
    const res = await h.inject({
      method: "PATCH",
      url: `/v1/sites/${other.siteIds[0]}`,
      headers,
      payload: { name: "Taken over" },
    });
    expect(res.statusCode).toBe(404);
    const del = await h.inject({ method: "DELETE", url: `/v1/sites/${other.siteIds[1]}`, headers });
    expect(del.statusCode).toBe(404);
  });
});
