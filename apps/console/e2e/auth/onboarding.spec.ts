// Synthetic test data (CLAUDE.md §5.2): people and sites under stack.example.test; not real data.
/**
 * One onboarding, end to end (F-31 Goal 9; plan item 29), on the dev stack
 * through the console and Keycloak's real pages:
 * - the tenant admin of the global setup creates two sites;
 * - they invite a second tenant admin and a site manager;
 * - the site manager invites an operator for one site;
 * - each first sign-in works with its code;
 * - a revoke, a suspend and a removal take effect on the next request.
 *
 * A second journey (F-39 plan item 40): the super admin creates a tenant on
 * the Tenants page, and its first admin signs in with the code.
 *
 * The codes pass through this test, so it records no trace, screenshot or
 * video: they are never written to disk (rule 15).
 */
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { completeKeycloakSignIn, readPeople, statePath, type Person } from "./stack";

test.use({ trace: "off", screenshot: "off", video: "off" });

const run = Date.now().toString(36);

async function newContext(
  browser: Browser,
  info: TestInfo,
  state?: "tenantAdmin" | "superAdmin",
): Promise<BrowserContext> {
  const options: Parameters<Browser["newContext"]>[0] = {
    ignoreHTTPSErrors: info.project.use.ignoreHTTPSErrors ?? false,
  };
  if (info.project.use.baseURL !== undefined) options.baseURL = info.project.use.baseURL;
  if (state !== undefined) options.storageState = statePath(state);
  return browser.newContext(options);
}

// New accounts must be within the tenant's email domain (F-31 decision 19).
const person = (local: string): Person => ({
  email: `${local}-${run}@${readPeople().domain}`,
  password: "",
  totpSecret: "",
  lastStep: 0,
});
const newPassword = () => `Onboard-${Math.random().toString(36).slice(2)}-${run}`;

async function addSite(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "Add a site" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a site" });
  await dialog.getByRole("textbox", { name: "Name" }).fill(name);
  await dialog.getByRole("combobox", { name: "Timezone" }).fill("Europe/Skop");
  await page.getByRole("option", { name: "Europe/Skopje" }).click();
  await dialog.getByRole("button", { name: "Add site" }).click();
  await expect(page.getByRole("cell", { name, exact: true })).toBeVisible();
}

/** Fills the invite dialog and answers the link and code it shows once. */
async function invite(
  page: Page,
  who: { email: string; first: string; last: string; role: string; site?: string },
): Promise<{ link: string; code: string }> {
  await page.getByRole("button", { name: "Invite a person" }).click();
  const dialog = page.getByRole("dialog", { name: "Invite a person" });
  await dialog.getByRole("textbox", { name: "Email" }).fill(who.email);
  await dialog.getByRole("textbox", { name: "First name" }).fill(who.first);
  await dialog.getByRole("textbox", { name: "Last name" }).fill(who.last);
  await dialog.getByRole("combobox", { name: "Role" }).click();
  await page.getByRole("option", { name: who.role, exact: true }).click();
  if (who.site !== undefined) {
    await dialog.getByRole("combobox", { name: "Site" }).click();
    await page.getByRole("option", { name: who.site, exact: true }).click();
  }
  await dialog.getByRole("button", { name: "Send invitation" }).click();
  const result = page.getByRole("dialog", { name: /^Invitation for/ });
  const link = await result.getByRole("textbox", { name: "Invitation link" }).inputValue();
  const code = await result.getByRole("textbox", { name: "One-time code" }).inputValue();
  await result.getByRole("button", { name: "Done" }).click();
  return { link, code };
}

/** The invitee's first sign-in from the link, in a fresh browser. */
async function firstSignIn(
  browser: Browser,
  info: TestInfo,
  p: Person,
  issued: { link: string; code: string },
): Promise<BrowserContext> {
  const context = await newContext(browser, info);
  const page = await context.newPage();
  await page.goto(new URL(issued.link).pathname + new URL(issued.link).search);
  await completeKeycloakSignIn(page, p, { code: issued.code, newPassword: newPassword() });
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  return context;
}

async function me(context: BrowserContext) {
  const res = await context.request.get("/v1/me");
  return {
    status: res.status(),
    body: res.ok() ? ((await res.json()) as Record<string, unknown>) : {},
  };
}

async function act(page: Page, name: string, item: string | RegExp, confirm: string | RegExp) {
  await page.getByRole("button", { name: `Actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: item }).click();
  await page.getByRole("button", { name: confirm }).click();
  await expect(page.getByRole("alertdialog")).toBeHidden();
}

test("one onboarding: sites, invitations, first sign-ins, then revoke, suspend and remove", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const { alias } = readPeople();
  const north = `North ${run}`;
  const south = `South ${run}`;

  // The tenant admin creates two sites.
  const adminContext = await newContext(browser, info, "tenantAdmin");
  const admin = await adminContext.newPage();
  await admin.goto("/sites");
  await addSite(admin, north);
  await addSite(admin, south);

  // ... and invites a second tenant admin and a site manager.
  await admin.goto("/users");
  const second = person("second-admin");
  const secondIssued = await invite(admin, {
    email: second.email,
    first: "Ada",
    last: `Second ${run}`,
    role: "Tenant admin",
  });
  expect(secondIssued.link).toContain(`org=${alias}`);
  expect(secondIssued.link).toContain("step_up=1");
  const manager = person("site-manager");
  const managerIssued = await invite(admin, {
    email: manager.email,
    first: "Mia",
    last: `Manager ${run}`,
    role: "Site manager",
  });

  // Each first sign-in works with its code; the tenant admin sets up the authenticator.
  const secondContext = await firstSignIn(browser, info, second, secondIssued);
  expect((await me(secondContext)).body).toMatchObject({
    tenant: { alias, grants: [{ role: "tenant_admin", siteId: null }] },
  });
  const managerContext = await firstSignIn(browser, info, manager, managerIssued);

  // The site manager invites an operator for one site.
  const managerPage = await managerContext.newPage();
  await managerPage.goto("/users");
  const operator = person("operator");
  const operatorIssued = await invite(managerPage, {
    email: operator.email,
    first: "Oto",
    last: `Operator ${run}`,
    role: "Operator",
    site: north,
  });
  const operatorContext = await firstSignIn(browser, info, operator, operatorIssued);
  const operatorMe = await me(operatorContext);
  expect(operatorMe.body).toMatchObject({ tenant: { grants: [{ role: "operator" }] } });

  // A revoke, a suspend and a removal take effect on the next request.
  await admin.reload();
  await act(admin, `Oto Operator ${run}`, `Revoke Operator · ${north}`, "Revoke role");
  expect((await me(operatorContext)).body).toMatchObject({ tenant: { grants: [] } });

  await act(admin, `Mia Manager ${run}`, "Suspend", `Suspend Mia Manager ${run}`);
  expect((await me(managerContext)).status).toBe(401);

  await act(admin, `Ada Second ${run}`, "Remove from tenant", `Remove Ada Second ${run}`);
  expect((await me(secondContext)).status).toBe(401);

  for (const c of [adminContext, secondContext, managerContext, operatorContext]) await c.close();
});

test("the super admin creates a tenant on the Tenants page, and its first admin signs in", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  // Its own domain: a domain belongs to one tenant (F-39 D6).
  const domain = `${run}-c.${readPeople().domain}`;
  const alias = `onb-${run}`;
  const name = `Onboard Plant ${run}`;

  const superContext = await newContext(browser, info, "superAdmin");
  const page = await superContext.newPage();
  await page.goto("/tenants");
  // The platform routes need a recent second factor; past it, the console sends
  // the super admin to Keycloak for a step-up first.
  if (new URL(page.url()).pathname.startsWith("/auth/")) {
    await completeKeycloakSignIn(page, readPeople().superAdmin);
  }
  await expect(page.getByRole("heading", { name: "Tenants" })).toBeVisible();

  await page.getByRole("button", { name: "Create tenant" }).click();
  const dialog = page.getByRole("dialog", { name: "Create a tenant" });
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
  await dialog.getByRole("textbox", { name: "Alias" }).fill(alias);
  await dialog.getByRole("textbox", { name: "Email domains" }).fill(domain);
  const first = person("first-admin");
  first.email = `first-admin-${run}@${domain}`;
  await dialog.getByRole("textbox", { name: "First admin's email" }).fill(first.email);
  await dialog.getByRole("textbox", { name: "First name" }).fill("Fia");
  await dialog.getByRole("textbox", { name: "Last name" }).fill(`First ${run}`);
  await dialog.getByRole("button", { name: "Create tenant" }).click();

  const result = page.getByRole("dialog", { name: `${name} created` });
  const link = await result.getByRole("textbox", { name: "Invitation link" }).inputValue();
  const code = await result.getByRole("textbox", { name: "One-time code" }).inputValue();
  expect(link).toContain(`org=${alias}`);
  expect(link).toContain("step_up=1");
  await result.getByRole("button", { name: "Done" }).click();
  const row = page.getByRole("row", { name: new RegExp(name) });
  await expect(row.getByRole("button", { name: "Re-invite first admin" })).toBeVisible();

  // The first admin signs in with the code, sets a password and an authenticator,
  // and lands as the active tenant admin.
  const firstContext = await firstSignIn(browser, info, first, { link, code });
  expect((await me(firstContext)).body).toMatchObject({
    tenant: { alias, grants: [{ role: "tenant_admin", siteId: null }] },
  });

  // The tenant has its admin: the row no longer offers the re-invite.
  await page.reload();
  await expect(page.getByRole("cell", { name, exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: "Re-invite first admin" })).toHaveCount(0);

  for (const c of [superContext, firstContext]) await c.close();
});
