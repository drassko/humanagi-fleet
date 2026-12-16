// Synthetic test data: not real tenants or people (CLAUDE.md §5.2).
/**
 * Re-inviting a tenant's first admin (F-39 plan item 38): the optional reason,
 * the shown-once code, and the refusals.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { problem, stubApi, type Handler } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import { AWAITING, CODE, INVITED, superAdmin } from "./fixtures/synthetic/tenants";

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

async function open(invite: Handler) {
  const api = stubApi({
    "GET /v1/platform/tenants": () => ({ body: { items: [AWAITING] } }),
    [`POST /v1/platform/tenants/${AWAITING.tenantId}/admins`]: invite,
  });
  renderApp({ path: "/tenants", me: superAdmin(), features: productionFeatures });
  await page.getByRole("button", { name: "Re-invite first admin" }).click();
  await expect.element(page.getByText("Re-invite the first admin of Beta Plant")).toBeVisible();
  await page.getByRole("textbox", { name: "Email" }).fill("Ana@North.example.test");
  await page.getByRole("textbox", { name: "First name" }).fill("Ana");
  await page.getByRole("textbox", { name: "Last name" }).fill("Admin");
  return api;
}

const send = () => page.getByRole("button", { name: "Send invitation" }).click();

describe("re-inviting the first admin", () => {
  it("sends a null reason when none is given, and shows the code once", async () => {
    const api = await open(() => ({ status: 201, body: INVITED }));
    await send();
    await expect.element(page.getByRole("textbox", { name: "One-time code" })).toHaveValue(CODE);
    expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({
      admin: { email: "Ana@North.example.test", firstName: "Ana", lastName: "Admin" },
      reason: null,
    });
    await page.getByRole("button", { name: "Done" }).click();
    expect(page.getByText(CODE).query()).toBeNull();
  });

  it("sends the reason when given", async () => {
    const api = await open(() => ({ status: 201, body: INVITED }));
    await page.getByRole("textbox", { name: "Reason" }).fill("The first invitation expired");
    await send();
    await expect.element(page.getByRole("textbox", { name: "One-time code" })).toBeVisible();
    expect(api.calls.find((c) => c.method === "POST")?.body).toMatchObject({
      reason: "The first invitation expired",
    });
  });

  it("explains tenant-has-admins as a banner", async () => {
    await open(() => problem("tenant-has-admins", 409));
    await send();
    await expect
      .element(page.getByText("already has an active tenant admin", { exact: false }))
      .toBeVisible();
  });

  it("puts email-domain-not-allowed on the email field", async () => {
    await open(() => problem("email-domain-not-allowed", 403));
    await send();
    await expect
      .element(
        page.getByText("The admin's email must use one of the tenant's email domains", {
          exact: false,
        }),
      )
      .toBeVisible();
    expect(page.getByRole("alert").query()).toBeNull();
  });
});
