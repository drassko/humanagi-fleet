// Synthetic test data: not real people or sites (CLAUDE.md §5.2).
/**
 * The Users and roles page by role and theme (F-31, plan item 26): the people
 * each role sees, the inviter and "joined with a code", actions by capability,
 * and the confirmation before making someone who joined with a code a tenant
 * admin.
 */
import { personaById, SITE_A, SITE_B } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { stubApi } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import { mergePeople, stateOf } from "./UsersPage";
import type { Person } from "../people-api";

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

const SITES = {
  items: [
    {
      id: SITE_A,
      name: "Plant North",
      timezone: "UTC",
      address: null,
      updatedAt: "2026-12-17T10:00:00.000Z",
    },
    {
      id: SITE_B,
      name: "Plant South",
      timezone: "UTC",
      address: null,
      updatedAt: "2026-12-17T10:00:00.000Z",
    },
  ],
  nextCursor: null,
};

const ana: Person = {
  membershipId: "8c2f0c4b-0000-4000-8000-000000000001",
  personId: "7b2f0c4b-0000-4000-8000-000000000001",
  name: "Ana Invitee",
  email: "ana@example.test",
  status: "active",
  invitedUntil: null,
  invitedBy: { personId: "7b2f0c4b-0000-4000-8000-000000000009", name: "Tara Admin" },
  joinedWithCode: true,
  grants: [{ grantId: "g-1", role: "operator", siteId: SITE_A, readOnly: false }],
};

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the Users page (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("shows a tenant admin everyone with the inviter and every action", async () => {
      stubApi({
        "GET /v1/sites": () => ({ body: SITES }),
        "GET /v1/people": () => ({ body: { items: [ana], nextCursor: null } }),
      });
      renderApp({ path: "/users", me: persona("tenant-admin"), features: productionFeatures });
      await expect.element(page.getByText("Ana Invitee")).toBeVisible();
      await expect.element(page.getByText("Tara Admin · joined with a code")).toBeVisible();
      await expect.element(page.getByText("Operator · Plant North")).toBeVisible();
      await page.getByRole("button", { name: "Actions for Ana Invitee" }).click();
      for (const name of [
        "Add a role",
        "Revoke Operator · Plant North",
        "Suspend",
        "Remove from tenant",
      ])
        await expect.element(page.getByRole("menuitem", { name })).toBeVisible();
    });

    it("asks before making someone who joined with a code a tenant admin", async () => {
      const api = stubApi({
        "GET /v1/sites": () => ({ body: SITES }),
        "GET /v1/people": () => ({ body: { items: [ana], nextCursor: null } }),
        [`POST /v1/people/${ana.personId}/grants`]: () => ({
          status: 201,
          body: { grantId: "g-2", role: "tenant_admin", siteId: null, readOnly: false },
        }),
      });
      renderApp({ path: "/users", me: persona("tenant-admin"), features: productionFeatures });
      await page.getByRole("button", { name: "Actions for Ana Invitee" }).click();
      await page.getByRole("menuitem", { name: "Add a role" }).click();
      await page.getByRole("combobox", { name: "Role" }).click();
      await page.getByRole("option", { name: "Tenant admin" }).click();
      await page.getByRole("button", { name: "Add role" }).click();
      await expect.element(page.getByText(/joined with a code that Tara Admin sent/)).toBeVisible();
      expect(api.calls.some((c) => c.method === "POST")).toBe(false);
      await page.getByRole("button", { name: "Make Ana Invitee a tenant admin" }).click();
      await expect.poll(() => api.calls.some((c) => c.method === "POST")).toBe(true);
    });

    it("shows a site manager the people of their sites, with basic-role actions only", async () => {
      stubApi({
        "GET /v1/sites": () => ({ body: { ...SITES, items: [SITES.items[0]] } }),
        [`GET /v1/sites/${SITE_A}/people`]: () => ({
          body: {
            items: [
              {
                ...ana,
                grants: [
                  ...ana.grants,
                  { grantId: "g-all", role: "viewer", siteId: null, readOnly: true },
                ],
              },
            ],
            nextCursor: null,
          },
        }),
      });
      renderApp({ path: "/users", me: persona("site-manager"), features: productionFeatures });
      await expect.element(page.getByText("Ana Invitee")).toBeVisible();
      await page.getByRole("button", { name: "Actions for Ana Invitee" }).click();
      await expect
        .element(page.getByRole("menuitem", { name: "Revoke Operator · Plant North" }))
        .toBeVisible();
      for (const name of ["Revoke Viewer · All sites", "Suspend", "Remove from tenant"])
        expect(page.getByRole("menuitem", { name }).elements()).toHaveLength(0);
    });
  });
}

describe("the people list's helpers", () => {
  it("merges a site manager's lists by person, a grant once", () => {
    const allSites = { grantId: "g-all", role: "viewer" as const, siteId: null, readOnly: true };
    const merged = mergePeople([
      [{ ...ana, grants: [ana.grants[0]!, allSites] }],
      [{ ...ana, grants: [allSites] }],
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.grants.map((g) => g.grantId)).toEqual(["g-1", "g-all"]);
  });

  it("shows an invitation past its expiry as expired", () => {
    const invited = {
      ...ana,
      status: "invited" as const,
      invitedUntil: "2026-12-01T00:00:00.000Z",
    };
    expect(stateOf(invited, new Date("2026-12-17T00:00:00Z"))).toBe("expired");
    expect(stateOf(invited, new Date("2026-11-30T00:00:00Z"))).toBe("invited");
  });
});
