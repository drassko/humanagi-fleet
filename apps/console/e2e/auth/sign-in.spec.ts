/**
 * Sign-in scenarios against the dev stack (F-04, Technical Plan §14; plan
 * item 31). The global setup made the first sign-ins; each test here signs in
 * again in its own browser context. Every page, Keycloak's included, is
 * watched for Content Security Policy violations.
 */
import {
  expect,
  test as base,
  type Browser,
  type BrowserContext,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { watchPage, type PageWatch } from "../support/me";
import { completeKeycloakSignIn, readPeople, statePath, writePeople, type People } from "./stack";

let people: People;

const test = base.extend<{ people: People }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright fixtures take their dependencies first
  people: async ({}, use) => {
    people = readPeople();
    await use(people);
    // TOTP steps used in this test carry over to the next.
    writePeople(people);
  },
});

async function newContext(
  browser: Browser,
  info: TestInfo,
  state?: "superAdmin" | "tenantAdmin",
): Promise<BrowserContext> {
  const options: Parameters<Browser["newContext"]>[0] = {
    ignoreHTTPSErrors: info.project.use.ignoreHTTPSErrors ?? false,
  };
  if (info.project.use.baseURL !== undefined) options.baseURL = info.project.use.baseURL;
  if (state !== undefined) options.storageState = statePath(state);
  return browser.newContext(options);
}

async function watchedPage(context: BrowserContext, info: TestInfo): Promise<[Page, PageWatch]> {
  const page = await context.newPage();
  const watch = await watchPage(page, new URL(info.project.use.baseURL ?? "").origin);
  return [page, watch];
}

async function me(page: Page): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await page.request.get("/v1/me");
  return {
    status: res.status(),
    body: res.ok() ? ((await res.json()) as Record<string, unknown>) : {},
  };
}

const tenantLink = (p: People, extra = "") => `/v1/auth/login?intent=tenant&org=${p.alias}${extra}`;

test("the super admin's first sign-in, with the authenticator set up on the way, reached the platform", async ({
  browser,
  people: p,
}, info) => {
  // A platform session exists only at level 2: the first request asked for
  // the second factor while the authenticator setup was still pending.
  const context = await newContext(browser, info, "superAdmin");
  const [page, watch] = await watchedPage(context, info);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const answer = await me(page);
  expect(answer.status).toBe(200);
  expect(answer.body).toMatchObject({
    person: { email: p.superAdmin.email },
    platform: { roles: ["super_admin"] },
    tenant: null,
  });
  expect(await watch.violations()).toEqual([]);
  await context.close();
});

test("the tenant admin's first sign-in reached the tenant", async ({
  browser,
  people: p,
}, info) => {
  const context = await newContext(browser, info, "tenantAdmin");
  const [page] = await watchedPage(context, info);
  await page.goto("/");
  expect((await me(page)).body).toMatchObject({
    person: { email: p.tenantAdmin.email },
    tenant: { alias: p.alias, grants: [{ role: "tenant_admin", siteId: null }] },
  });
  await context.close();
});

test("a tenant admin's later sign-in with intent=auto asks for the password, then the OTP", async ({
  browser,
  people: p,
}, info) => {
  const context = await newContext(browser, info);
  const [page, watch] = await watchedPage(context, info);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "You're signed out" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const steps = await completeKeycloakSignIn(page, p.tenantAdmin);
  expect(steps.slice(-2)).toEqual(["password", "otp"]);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  expect(page.url()).not.toContain("signed_in");
  expect((await me(page)).body).toMatchObject({ tenant: { alias: p.alias } });
  expect(await watch.violations()).toEqual([]);
  await context.close();
});

test("No access for a person whose membership is suspended", async ({
  browser,
  people: p,
}, info) => {
  const context = await newContext(browser, info);
  const [page, watch] = await watchedPage(context, info);
  await page.goto("/v1/auth/login?intent=auto");
  await completeKeycloakSignIn(page, p.suspended);
  await expect(page).toHaveURL(/\/no-access\?reason=no_membership$/);
  await expect(page.getByRole("heading", { level: 1, name: "No access" })).toBeVisible();
  await expect(page.getByText("You don't have access to this organization yet.")).toBeVisible();
  expect((await me(page)).status).toBe(401);
  expect(await watch.violations()).toEqual([]);
  await context.close();
});

test("sign-out ends our session and Keycloak's; the next sign-in asks for the password", async ({
  browser,
  people: p,
}, info) => {
  const context = await newContext(browser, info);
  const [page, watch] = await watchedPage(context, info);
  await page.goto(tenantLink(p));
  await completeKeycloakSignIn(page, p.tenantAdmin);
  await page.getByRole("button", { name: /account menu for/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  // Keycloak's logout confirmation (no ID token is sent, §5).
  await page.getByRole("button", { name: /log ?out/i }).click();
  await expect(page).toHaveURL(/\/signed-out$/);
  await expect(page.getByRole("heading", { level: 1, name: "You're signed out" })).toBeVisible();
  expect((await me(page)).status).toBe(401);
  const keycloakCookies = (await context.cookies()).map((c) => c.name);
  expect(keycloakCookies).not.toContain("KEYCLOAK_IDENTITY");

  await page.goto(tenantLink(p));
  expect(await completeKeycloakSignIn(page, p.tenantAdmin)).toContain("password");
  expect(await watch.violations()).toEqual([]);
  await context.close();
});

test("a sign-in started from a link on another site completes", async ({
  browser,
  people: p,
}, info) => {
  const context = await newContext(browser, info);
  const page = await context.newPage();
  const target = new URL(tenantLink(p, "&return_to=/"), info.project.use.baseURL).href;
  await page.setContent(`<a href="${target}">Sign in to HumanAGI Fleet</a>`);
  await page.getByRole("link", { name: "Sign in to HumanAGI Fleet" }).click();
  await completeKeycloakSignIn(page, p.tenantAdmin);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  expect((await me(page)).status).toBe(200);
  await context.close();
});

test("with several tabs open, each shows Signed out, and one sign-in reloads them all", async ({
  browser,
  people: p,
}, info) => {
  const context = await newContext(browser, info);
  const first = await context.newPage();
  const second = await context.newPage();
  for (const tab of [first, second]) {
    await tab.goto("/");
    await expect(tab.getByRole("heading", { level: 1, name: "You're signed out" })).toBeVisible();
  }
  await first.getByRole("button", { name: "Sign in", exact: true }).click();
  await completeKeycloakSignIn(first, p.tenantAdmin);
  await expect(first.getByRole("navigation", { name: "Main" })).toBeVisible();
  // The other tab reloads on the broadcast and finds the new session.
  await expect(second.getByRole("navigation", { name: "Main" })).toBeVisible();
  await context.close();
});

test("two second-factor sign-ins in a row each ask for the password and then the OTP", async ({
  browser,
  people: p,
}, info) => {
  const context = await newContext(browser, info);
  const [page, watch] = await watchedPage(context, info);
  for (let i = 0; i < 2; i += 1) {
    await page.goto(tenantLink(p, "&step_up=1"));
    const steps = await completeKeycloakSignIn(page, p.tenantAdmin);
    expect(steps.slice(-2), `sign-in ${i + 1}`).toEqual(["password", "otp"]);
    await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  }
  expect(await watch.violations()).toEqual([]);
  await context.close();
});

test("a sign-in whose redirect lost prompt=login is refused (stale_authentication)", async ({
  browser,
  people: p,
}, info) => {
  const context = await newContext(browser, info);
  const page = await context.newPage();
  await page.goto(tenantLink(p));
  await completeKeycloakSignIn(page, p.tenantAdmin);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  // Keycloak's session now predates the next sign-in's start by more than the 5 s skew.
  await page.waitForTimeout(7_000);

  const start = await page.request.get(tenantLink(p), { maxRedirects: 0 });
  expect(start.status()).toBe(303);
  const tampered = new URL(start.headers()["location"] ?? "");
  expect(tampered.searchParams.get("prompt")).toBe("login");
  tampered.searchParams.delete("prompt");
  await page.goto(tampered.href);
  await expect(page).toHaveURL(/\/no-access\?reason=stale_authentication$/);
  await context.close();
});
