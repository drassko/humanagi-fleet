// Synthetic test data: not real tenants or sites (CLAUDE.md §5.2).
/**
 * The Sites page by role and theme (F-31, plan item 26): what each role sees
 * and may do, creating a site, and the site-in-use refusal.
 */
import { personaById, SITE_A, SITE_B } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { problem, stubApi } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

const site = (id: string, name: string) => ({
  id,
  name,
  timezone: "Europe/Skopje",
  address: null,
  updatedAt: "2026-12-17T10:00:00.000Z",
});

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the Sites page (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("shows a tenant admin every site with Add, Edit and Delete", async () => {
      stubApi({
        "GET /v1/sites": () => ({
          body: {
            items: [site(SITE_A, "Plant North"), site(SITE_B, "Plant South")],
            nextCursor: null,
          },
        }),
      });
      renderApp({ path: "/sites", me: persona("tenant-admin"), features: productionFeatures });
      await expect.element(page.getByRole("heading", { name: "Sites" })).toBeVisible();
      await expect.element(page.getByText("Plant South")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Add a site" })).toBeVisible();
      await page.getByRole("button", { name: "Actions for Plant North" }).click();
      await expect.element(page.getByRole("menuitem", { name: "Edit site" })).toBeVisible();
      await expect.element(page.getByRole("menuitem", { name: "Delete site" })).toBeVisible();
    });

    it("lets a site manager edit their site only, never add or delete", async () => {
      stubApi({
        "GET /v1/sites": () => ({
          body: { items: [site(SITE_A, "Plant North")], nextCursor: null },
        }),
      });
      renderApp({ path: "/sites", me: persona("site-manager"), features: productionFeatures });
      await expect.element(page.getByText("Plant North")).toBeVisible();
      expect(page.getByRole("button", { name: "Add a site" }).elements()).toHaveLength(0);
      await page.getByRole("button", { name: "Actions for Plant North" }).click();
      await expect.element(page.getByRole("menuitem", { name: "Edit site" })).toBeVisible();
      expect(page.getByRole("menuitem", { name: "Delete site" }).elements()).toHaveLength(0);
    });

    it("creates a site", async () => {
      const api = stubApi({
        "GET /v1/sites": () => ({ body: { items: [], nextCursor: null } }),
        "POST /v1/sites": (body) => ({
          status: 201,
          body: site(SITE_A, (body as { name: string }).name),
        }),
      });
      renderApp({ path: "/sites", me: persona("tenant-admin"), features: productionFeatures });
      await page.getByRole("button", { name: "Add a site" }).click();
      await page.getByRole("textbox", { name: "Name" }).fill("Plant East");
      await page.getByRole("combobox", { name: "Timezone" }).fill("Europe/Skop");
      await page.getByRole("option", { name: "Europe/Skopje" }).click();
      await page.getByRole("button", { name: "Add site" }).click();
      await expect.poll(() => api.calls.some((c) => c.method === "POST")).toBe(true);
      expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({
        name: "Plant East",
        timezone: "Europe/Skopje",
      });
    });

    it("explains why a site in use cannot be deleted", async () => {
      stubApi({
        "GET /v1/sites": () => ({
          body: { items: [site(SITE_A, "Plant North")], nextCursor: null },
        }),
        [`DELETE /v1/sites/${SITE_A}`]: () => problem("site-in-use", 409),
      });
      renderApp({ path: "/sites", me: persona("tenant-admin"), features: productionFeatures });
      await page.getByRole("button", { name: "Actions for Plant North" }).click();
      await page.getByRole("menuitem", { name: "Delete site" }).click();
      await page.getByRole("button", { name: "Delete Plant North" }).click();
      await expect
        .element(
          page.getByText("People still have roles on this site. Revoke them before deleting it."),
        )
        .toBeVisible();
    });
  });
}
