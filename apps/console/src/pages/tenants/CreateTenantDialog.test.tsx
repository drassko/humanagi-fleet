// Synthetic test data: not real tenants or people (CLAUDE.md §5.2).
/**
 * Creating a tenant from the Tenants page (F-39 plan item 38): the
 * shown-once code, refusals on their fields or as a banner, and "Try again"
 * after a 503.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { problem, stubApi, type Handler } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import { CODE, CREATED, LINK, superAdmin } from "./fixtures/synthetic/tenants";

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

function open(create: Handler) {
  const api = stubApi({
    "GET /v1/platform/tenants": () => ({ body: { items: [] } }),
    "POST /v1/platform/tenants": create,
  });
  renderApp({ path: "/tenants", me: superAdmin(), features: productionFeatures });
  return api;
}

async function fill() {
  await page.getByRole("button", { name: "Create tenant" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("New Plant");
  await page.getByRole("textbox", { name: "Alias" }).fill("new-plant");
  await page
    .getByRole("textbox", { name: "Email domains" })
    .fill("new.example.test, Other.example.test");
  await page.getByRole("textbox", { name: "First admin's email" }).fill("ana@new.example.test");
  await page.getByRole("textbox", { name: "First name" }).fill("Ana");
  await page.getByRole("textbox", { name: "Last name" }).fill("Admin");
}

const submit = () => page.getByRole("button", { name: "Create tenant" }).last().click();

describe("creating a tenant", () => {
  it("shows the link and the code once, and the code is gone after closing", async () => {
    const api = open(() => ({ status: 201, body: CREATED }));
    await fill();
    await submit();
    await expect.element(page.getByText("New Plant created")).toBeVisible();
    await expect
      .element(page.getByText("This code is shown once.", { exact: false }))
      .toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Invitation link" })).toHaveValue(LINK);
    await expect.element(page.getByRole("textbox", { name: "One-time code" })).toHaveValue(CODE);
    expect(api.calls.find((c) => c.method === "POST")?.body).toMatchObject({
      emailDomains: ["new.example.test", "Other.example.test"],
    });

    await page.getByRole("button", { name: "Done" }).click();
    expect(page.getByText(CODE).query()).toBeNull();
    await page.getByRole("button", { name: "Create tenant" }).click();
    expect(page.getByRole("textbox", { name: "One-time code" }).query()).toBeNull();
  });

  it("says no code is needed for an existing account", async () => {
    open(() => ({ status: 201, body: { ...CREATED, code: undefined } }));
    await fill();
    await submit();
    await expect.element(page.getByText("No code needed")).toBeVisible();
  });

  it("checks the fields before sending", async () => {
    const api = open(() => ({ status: 201, body: CREATED }));
    await page.getByRole("button", { name: "Create tenant" }).click();
    await page.getByRole("textbox", { name: "Alias" }).fill("Bad Alias");
    await submit();
    await expect.element(page.getByText("Enter the tenant's name.")).toBeVisible();
    await expect
      .element(page.getByText("Use lower-case letters, digits and hyphens", { exact: false }))
      .toBeVisible();
    await expect.element(page.getByText("Enter at least one email domain.")).toBeVisible();
    expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("puts alias-taken, domain-taken and email-domain-not-allowed on their fields", async () => {
    const cases: [string, number, string][] = [
      ["alias-taken", 409, "Another tenant already uses this alias."],
      ["domain-taken", 409, "One of these email domains already belongs to another tenant."],
      [
        "email-domain-not-allowed",
        403,
        "The admin's email must use one of the tenant's email domains",
      ],
    ];
    for (const [slug, status, text] of cases) {
      open(() => problem(slug, status));
      await fill();
      await submit();
      await expect.element(page.getByText(text, { exact: false })).toBeVisible();
      expect(page.getByRole("alert").query()).toBeNull();
      unmountApp();
      vi.restoreAllMocks();
    }
  });

  it("shows other refusals as a banner, with no Try again", async () => {
    open(() => problem("tenant-exists", 409));
    await fill();
    await submit();
    await expect
      .element(page.getByText("This tenant is already set up.", { exact: false }))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Create tenant" }).last()).toBeVisible();
    expect(page.getByRole("button", { name: "Try again" }).query()).toBeNull();
  });

  it("offers Try again after a 503 and sends the same request", async () => {
    let attempt = 0;
    const api = open(() => {
      attempt += 1;
      return attempt === 1
        ? problem("provisioning-unavailable", 503)
        : { status: 201, body: CREATED };
    });
    await fill();
    await submit();
    await expect
      .element(page.getByText("Tenant setup could not be reached.", { exact: false }))
      .toBeVisible();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect.element(page.getByRole("textbox", { name: "One-time code" })).toBeVisible();
    const posts = api.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[0]?.body).toEqual(posts[1]?.body);
  });
});
