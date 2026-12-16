// Synthetic test data: not real tenants or people (CLAUDE.md §5.2).
/**
 * The Tenants page in both themes (F-39 plan item 38): the three statuses and
 * their actions, "Finish setup" with the stored fields locked, and the
 * recovery after a create timed out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { problem, stubApi } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import {
  ACTIVE,
  AWAITING,
  INVITED,
  SETTING_UP,
  superAdmin,
  SUSPENDED,
} from "./fixtures/synthetic/tenants";
import { RECOVER_REASON } from "./labels";

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

const row = (name: string) => page.getByRole("row", { name: new RegExp(name) });

for (const theme of ["dark", "light"] as const) {
  describe(`the Tenants page (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("shows every status with its word, and only the action each status allows", async () => {
      stubApi({
        "GET /v1/platform/tenants": () => ({
          body: { items: [SETTING_UP, AWAITING, ACTIVE, SUSPENDED] },
        }),
      });
      renderApp({ path: "/tenants", me: superAdmin(), features: productionFeatures });
      await expect.element(page.getByRole("heading", { name: "Tenants" })).toBeVisible();

      await expect.element(row("Alpha Plant").getByText("Setting up")).toBeVisible();
      await expect.element(row("Alpha Plant").getByText("since", { exact: false })).toBeVisible();
      await expect
        .element(row("Alpha Plant").getByRole("button", { name: "Finish setup" }))
        .toBeVisible();
      expect(
        row("Alpha Plant").getByRole("button", { name: "Re-invite first admin" }).query(),
      ).toBeNull();

      await expect
        .element(row("Beta Plant").getByRole("button", { name: "Re-invite first admin" }))
        .toBeVisible();
      await expect.element(row("Gamma Plant").getByText("Active")).toBeVisible();
      expect(row("Gamma Plant").getByRole("button").query()).toBeNull();
      await expect.element(row("Delta Plant").getByText("Suspended")).toBeVisible();
      expect(row("Delta Plant").getByRole("button").query()).toBeNull();
    });

    it("fills in and locks the stored fields on Finish setup", async () => {
      const api = stubApi({
        "GET /v1/platform/tenants": () => ({ body: { items: [SETTING_UP] } }),
        "POST /v1/platform/tenants": () => ({
          status: 201,
          body: { ...INVITED, tenantId: SETTING_UP.tenantId },
        }),
      });
      renderApp({ path: "/tenants", me: superAdmin(), features: productionFeatures });
      await row("Alpha Plant").getByRole("button", { name: "Finish setup" }).click();
      const name = page.getByRole("textbox", { name: "Name", exact: true });
      await expect.element(name).toHaveValue("Alpha Plant");
      await expect.element(name).toHaveAttribute("readonly");
      await expect
        .element(page.getByRole("textbox", { name: "Alias" }))
        .toHaveAttribute("readonly");
      const domains = page.getByRole("textbox", { name: "Email domains" });
      await expect.element(domains).toHaveValue("alpha.example.test, alpha2.example.test");
      await expect.element(domains).toHaveAttribute("readonly");
      await expect
        .element(page.getByRole("textbox", { name: "First admin's email" }))
        .toHaveValue("");

      await page
        .getByRole("textbox", { name: "First admin's email" })
        .fill("ana@alpha.example.test");
      await page.getByRole("textbox", { name: "First name" }).fill("Ana");
      await page.getByRole("textbox", { name: "Last name" }).fill("Admin");
      await page.getByRole("button", { name: "Finish setup" }).click();
      await expect.element(page.getByRole("textbox", { name: "One-time code" })).toBeVisible();
      expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({
        name: "Alpha Plant",
        alias: "alpha-plant",
        emailDomains: ["alpha.example.test", "alpha2.example.test"],
        admin: { email: "ana@alpha.example.test", firstName: "Ana", lastName: "Admin" },
      });
    });

    it("after a timeout, refreshes and offers to recover the first admin's code", async () => {
      let listed = [ACTIVE];
      const api = stubApi({
        "GET /v1/platform/tenants": () => ({ body: { items: listed } }),
        "POST /v1/platform/tenants": () => problem("provisioning-timeout", 504),
        [`POST /v1/platform/tenants/${AWAITING.tenantId}/admins`]: () => ({
          status: 201,
          body: INVITED,
        }),
      });
      renderApp({ path: "/tenants", me: superAdmin(), features: productionFeatures });
      await page.getByRole("button", { name: "Create tenant" }).click();
      await page.getByRole("textbox", { name: "Name", exact: true }).fill("Beta Plant");
      await page.getByRole("textbox", { name: "Alias" }).fill("beta-plant");
      await page.getByRole("textbox", { name: "Email domains" }).fill("north.example.test");
      await page
        .getByRole("textbox", { name: "First admin's email" })
        .fill("ana@north.example.test");
      await page.getByRole("textbox", { name: "First name" }).fill("Ana");
      await page.getByRole("textbox", { name: "Last name" }).fill("Admin");
      // The broker finished after api stopped waiting.
      listed = [ACTIVE, AWAITING];
      await page.getByRole("button", { name: "Create tenant" }).last().click();

      await expect
        .element(page.getByText("Setup of beta-plant did not answer in time"))
        .toBeVisible();
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.getByRole("button", { name: "Recover the first admin's code" }).click();
      await expect
        .element(page.getByRole("textbox", { name: "Reason" }))
        .toHaveValue(RECOVER_REASON);
      await page.getByRole("textbox", { name: "Email" }).fill("ana@north.example.test");
      await page.getByRole("textbox", { name: "First name" }).fill("Ana");
      await page.getByRole("textbox", { name: "Last name" }).fill("Admin");
      await page.getByRole("button", { name: "Send invitation" }).click();
      await expect.element(page.getByRole("textbox", { name: "One-time code" })).toBeVisible();
      expect(api.calls.filter((c) => c.method === "POST").at(-1)?.body).toMatchObject({
        reason: RECOVER_REASON,
      });
    });
  });
}
