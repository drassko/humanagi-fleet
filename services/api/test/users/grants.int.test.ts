// Synthetic test data (CLAUDE.md §5.2): tenants and people under example.test; not real data.
// Grants, suspend and the last tenant admin against PostgreSQL (F-31, plan
// item 12): delegation refusals by role, two admins demoting each other,
// suspension ending sessions, and another tenant untouched.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROBLEM_TYPES } from "../../src/plugins/problem.js";
import { SEED } from "../db/fixtures/synthetic/tenants.js";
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

const grantsOf = async (tenantId: string, personId: string) =>
  (
    await h.superuser.query<{ role: string; site_id: string | null }>(
      "SELECT role, site_id FROM app.role_grants WHERE tenant_id = $1 AND person_id = $2 ORDER BY role",
      [tenantId, personId],
    )
  ).rows;

describe("delegation", () => {
  it("a tenant admin grants and revokes any role; the rows and audit follow", async () => {
    const admin = await h.member(t, "tenant_admin");
    const target = await h.member(t, null);
    const headers = await h.headers(t, admin.personId, true);
    const res = await h.inject({
      method: "POST",
      url: `/v1/people/${target.personId}/grants`,
      headers,
      payload: { role: "site_manager", siteId: t.siteIds[1] },
    });
    expect(res.statusCode).toBe(201);
    const { grantId } = res.json<{ grantId: string }>();
    expect(await grantsOf(t.tenantId, target.personId)).toEqual([
      { role: "site_manager", site_id: t.siteIds[1] },
    ]);
    const revoked = await h.inject({ method: "DELETE", url: `/v1/grants/${grantId}`, headers });
    expect(revoked.statusCode).toBe(204);
    expect(await grantsOf(t.tenantId, target.personId)).toEqual([]);
    expect(await h.audits(t.tenantId, "users.role_grant.revoked")).toEqual([
      {
        stage: "done",
        details: { person_id: target.personId, role: "site_manager", site_id: t.siteIds[1] },
      },
    ]);
  });

  it("a site manager grants basic roles on their site, nothing else", async () => {
    const manager = await h.member(t, "site_manager", { siteId: t.siteIds[0] });
    const target = await h.member(t, null);
    const headers = await h.headers(t, manager.personId);
    const ok = await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/people/${target.personId}/grants`,
      headers,
      payload: { role: "analyst" },
    });
    expect(ok.statusCode).toBe(201);
    for (const [url, payload, status] of [
      [`/v1/sites/${t.siteIds[1]}/people/${target.personId}/grants`, { role: "viewer" }, 403],
      [`/v1/sites/${t.siteIds[0]}/people/${target.personId}/grants`, { role: "site_manager" }, 400],
      [`/v1/people/${target.personId}/grants`, { role: "viewer", siteId: null }, 403],
    ] as const) {
      const res = await h.inject({ method: "POST", url, headers, payload });
      expect(res.statusCode, url).toBe(status);
    }
    expect(await grantsOf(t.tenantId, target.personId)).toEqual([
      { role: "analyst", site_id: t.siteIds[0] },
    ]);
  });

  it("a viewer and an operator change nothing", async () => {
    const target = await h.member(t, null);
    for (const role of ["viewer", "operator"] as const) {
      const p = await h.member(t, role);
      const headers = await h.headers(t, p.personId);
      const res = await h.inject({
        method: "POST",
        url: `/v1/sites/${t.siteIds[0]}/people/${target.personId}/grants`,
        headers,
        payload: { role: "viewer" },
      });
      expect(res.statusCode).toBe(403);
    }
  });
});

describe("the last tenant admin", () => {
  it("of two admins demoting each other at once, exactly one gets last-admin", async () => {
    const a = await h.member(t, "tenant_admin");
    const b = await h.member(t, "tenant_admin");
    const grantOf = async (personId: string) =>
      (
        await h.superuser.query<{ id: string }>(
          "SELECT id FROM app.role_grants WHERE person_id = $1 AND tenant_id = $2",
          [personId, t.tenantId],
        )
      ).rows[0]?.id;
    const [ga, gb] = [await grantOf(a.personId), await grantOf(b.personId)];
    const [ha, hb] = [await h.headers(t, a.personId, true), await h.headers(t, b.personId, true)];
    const results = await Promise.all([
      h.inject({ method: "DELETE", url: `/v1/grants/${gb}`, headers: ha }),
      h.inject({ method: "DELETE", url: `/v1/grants/${ga}`, headers: hb }),
    ]);
    const statuses = results.map((r) => r.statusCode).sort();
    // The winner's revoke commits; the loser is refused, by the trigger (409)
    // or, when the winner committed first, by losing its own admin grant (403).
    expect(statuses[0]).toBe(204);
    expect([403, 409]).toContain(statuses[1]);
    const left = await h.superuser.query(
      "SELECT 1 FROM app.role_grants WHERE tenant_id = $1 AND role = 'tenant_admin'",
      [t.tenantId],
    );
    expect(left.rowCount).toBe(1);
  });

  it("refuses demoting the only admin, and the admin suspending themselves", async () => {
    const admin = await h.member(t, "tenant_admin");
    const headers = await h.headers(t, admin.personId, true);
    const grant = (
      await h.superuser.query<{ id: string }>(
        "SELECT id FROM app.role_grants WHERE person_id = $1",
        [admin.personId],
      )
    ).rows[0]?.id;
    const demote = await h.inject({ method: "DELETE", url: `/v1/grants/${grant}`, headers });
    expect(demote.statusCode).toBe(409);
    expect(demote.json()).toMatchObject({ type: PROBLEM_TYPES["last-admin"].type });
    const self = await h.inject({
      method: "POST",
      url: `/v1/people/${admin.personId}/suspend`,
      headers,
    });
    expect(self.json()).toMatchObject({ type: PROBLEM_TYPES["not-on-self"].type });
  });
});

describe("suspension", () => {
  it("ends the member's sessions in this tenant and refuses their next request", async () => {
    const admin = await h.member(t, "tenant_admin");
    const viewer = await h.member(t, "viewer");
    const viewerHeaders = await h.headers(t, viewer.personId);
    expect(
      (await h.inject({ method: "GET", url: "/v1/sites", headers: viewerHeaders })).statusCode,
    ).toBe(200);
    const res = await h.inject({
      method: "POST",
      url: `/v1/people/${viewer.personId}/suspend`,
      headers: await h.headers(t, admin.personId, true),
    });
    expect(res.json()).toMatchObject({ status: "suspended" });
    expect(
      (await h.inject({ method: "GET", url: "/v1/sites", headers: viewerHeaders })).statusCode,
    ).toBe(401);
    // Reactivation makes the kept grant apply again.
    await h.inject({
      method: "POST",
      url: `/v1/people/${viewer.personId}/reactivate`,
      headers: await h.headers(t, admin.personId, true),
    });
    expect(await grantsOf(t.tenantId, viewer.personId)).toEqual([
      { role: "viewer", site_id: t.siteIds[0] },
    ]);
  });

  it("never touches the same person in another tenant", async () => {
    const other = await h.tenant();
    const admin = await h.member(t, "tenant_admin");
    const shared = await h.member(t, "viewer");
    // The same person is also a member of the other tenant.
    await h.db.tx(
      { tenantId: other.tenantId, requestId: `test-${shared.personId}`, actor: { kind: "system" } },
      (q) =>
        q.query(
          "INSERT INTO app.memberships (tenant_id, person_id) VALUES (app.current_tenant(), $1)",
          [shared.personId],
        ),
      SEED,
    );
    const otherHeaders = await h.headers(other, shared.personId);
    await h.inject({
      method: "POST",
      url: `/v1/people/${shared.personId}/suspend`,
      headers: await h.headers(t, admin.personId, true),
    });
    const status = await h.superuser.query<{ status: string }>(
      "SELECT status FROM app.memberships WHERE tenant_id = $1 AND person_id = $2",
      [other.tenantId, shared.personId],
    );
    expect(status.rows).toEqual([{ status: "active" }]);
    expect(
      (await h.inject({ method: "GET", url: "/v1/sites", headers: otherHeaders })).statusCode,
    ).toBe(200);
  });
});
