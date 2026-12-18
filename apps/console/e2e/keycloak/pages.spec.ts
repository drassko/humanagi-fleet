// Synthetic test data (CLAUDE.md §5.2): people under example.test; not real data.
/**
 * Keycloak's pages in the console's look (F-04, Technical Plan §11; plan item
 * 36). Each page is reached by a named scenario, in both themes, and checked
 * with axe (contrast included) and for Content Security Policy violations. The
 * page's accessibility tree is compared with a committed snapshot, so a Keycloak
 * upgrade that changes a page fails here; a screenshot of each page is attached
 * to the report for review.
 *
 * Not reached here: the organization picker (needs a person in two
 * organizations) and the update-profile page (a person without a last name).
 * The bootstrap commands create neither; see the F-04 build notes.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Browser, type Page, type TestInfo } from "@playwright/test";
import { THEMES, watchPage } from "../support/me";
import { SETTINGS_KEY, type Theme } from "../../src/shell/settings";
import {
  bootstrap,
  completeKeycloakSignIn,
  freshOtp,
  readPeople,
  writePeople,
  type People,
  type Person,
} from "../auth/stack";

let people: People;

const test = base.extend<{ people: People }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright fixtures take their dependencies first
  people: async ({}, use) => {
    people = readPeople();
    await use(people);
    writePeople(people);
  },
});

/** A fixed address for the pages that show one, so the snapshots stay stable. */
const SHOWN_EMAIL = "person@stack.example.test";

async function themedPage(browser: Browser, info: TestInfo, theme: Theme): Promise<Page> {
  const context = await browser.newContext({
    ...(info.project.use.baseURL === undefined ? {} : { baseURL: info.project.use.baseURL }),
    ignoreHTTPSErrors: info.project.use.ignoreHTTPSErrors ?? false,
  });
  // The console's settings cache, which theme-init.js reads on Keycloak's pages too.
  await context.addInitScript(
    ([key, value]) =>
      localStorage.setItem(key, JSON.stringify({ theme: value, navCollapsed: false })),
    [SETTINGS_KEY, theme] as const,
  );
  return context.newPage();
}

/** The checks every page gets: theme, axe, CSP, the tree snapshot and a screenshot. */
async function checkPage(
  page: Page,
  info: TestInfo,
  theme: Theme,
  name: string,
  violations: () => Promise<string[]>,
) {
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(page.locator("#kc-header-wrapper")).toHaveText("HumanAGI Fleet");
  // Dynamic values (the authenticator key, run-unique emails) are replaced before the snapshot.
  await page.evaluate((email) => {
    const key = document.querySelector("#kc-totp-secret-key");
    if (key !== null) key.textContent = "SECRET KEY";
    // Keycloak lists the supported authenticator apps in no fixed order (it differs
    // between machines); sort them so the snapshot compares the page, not the order.
    const apps = document.querySelector("#kc-totp-supported-apps");
    if (apps !== null) {
      const items = Array.from(apps.children);
      items.sort((a, b) => (a.textContent ?? "").localeCompare(b.textContent ?? ""));
      apps.replaceChildren(...items);
    }
    for (const input of Array.from(
      document.querySelectorAll<HTMLInputElement>("#kc-attempted-username, #username"),
    )) {
      if (input.value !== "") input.value = email;
    }
  }, SHOWN_EMAIL);
  // CSP first: axe injects inline styles of its own while it runs.
  expect(await violations(), `${name} (${theme}) CSP`).toEqual([]);
  const axe = await new AxeBuilder({ page }).analyze();
  expect(
    axe.violations.map(
      (v) => `${v.id}: ${v.help} ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`,
    ),
    `${name} (${theme}) axe`,
  ).toEqual([]);
  if (theme === "dark") {
    await expect(page.locator("main")).toMatchAriaSnapshot({ name: `${name}.aria.yml` });
  }
  const shot = await page.screenshot();
  await info.attach(`${name}-${theme}.png`, { body: shot, contentType: "image/png" });
  // For a side-by-side review: KEYCLOAK_SHOTS_DIR=<folder> keeps every screenshot there.
  const dir = process.env["KEYCLOAK_SHOTS_DIR"];
  if (dir !== undefined && dir !== "") writeFileSync(join(dir, `${name}-${theme}.png`), shot);
}

async function watched(page: Page, info: TestInfo) {
  const watch = await watchPage(page, new URL(info.project.use.baseURL ?? "").origin);
  return watch.violations;
}

const newPerson = (
  label: string,
): { issued: ReturnType<typeof bootstrap> & { code: string }; person: Person } => {
  const run = `${label}-${Date.now().toString(36)}`;
  const issued = bootstrap("platform:create-super-admin", [
    "--email",
    `${run}@stack.example.test`,
    "--first-name",
    "Stack",
    "--last-name",
    "Pages",
  ]);
  // A super admin's code is never null; only an existing tenant admin's is (F-39 D4).
  const code = issued.code;
  if (code === null) throw new Error("No code was issued for the super admin");
  return {
    issued: { ...issued, code },
    person: { email: issued.email, password: "", totpSecret: "", lastStep: 0 },
  };
};

for (const theme of THEMES) {
  test.describe(`${theme} theme`, () => {
    test("sign in: email, then password, then a wrong password", async ({ browser }, info) => {
      const page = await themedPage(browser, info, theme);
      const violations = await watched(page, info);
      await page.goto("/v1/auth/login?intent=auto");
      await expect(page.locator("#username")).toBeVisible();
      await checkPage(page, info, theme, "sign-in-email", violations);

      await page.goto(`/v1/auth/login?intent=auto&login_hint=${encodeURIComponent(SHOWN_EMAIL)}`);
      await expect(page.locator("#password")).toBeVisible();
      await checkPage(page, info, theme, "sign-in-password", violations);

      await page.fill("#password", "not-the-password");
      await page.click("#kc-login");
      await expect(page.getByText("The email or password is not right.")).toBeVisible();
      await checkPage(page, info, theme, "sign-in-password-error", violations);
      await page.context().close();
    });

    test("first sign-in: authenticator setup, then a new password", async ({ browser }, info) => {
      const page = await themedPage(browser, info, theme);
      const violations = await watched(page, info);
      const { issued, person } = newPerson(`pages-first-${theme}`);
      await page.goto(issued.link);
      await page.fill("#password", issued.code);
      await page.click("#kc-login");
      await page.locator("#mode-manual").click();
      await expect(page.locator("#kc-totp-secret-key")).toBeVisible();
      person.totpSecret = ((await page.textContent("#kc-totp-secret-key")) ?? "").trim();
      await checkPage(page, info, theme, "authenticator-setup", violations);

      await page.fill("#totp", await freshOtp(person));
      await page.fill("#userLabel", "e2e");
      await page.click("#saveTOTPBtn");
      await expect(page.locator("#password-new")).toBeVisible();
      await checkPage(page, info, theme, "new-password", violations);
      await page.context().close();
    });

    test("second factor: the code page, then the sign-out confirmation", async ({
      browser,
      people: p,
    }, info) => {
      const page = await themedPage(browser, info, theme);
      const violations = await watched(page, info);
      await page.goto(`/v1/auth/login?intent=tenant&org=${p.alias}&step_up=1`);
      await page.fill("#username", p.tenantAdmin.email).catch(() => undefined);
      if (await page.locator("#kc-login").isVisible()) {
        if (!(await page.locator("#password").isVisible())) await page.click("#kc-login");
      }
      await page.fill("#password", p.tenantAdmin.password);
      await page.click("#kc-login");
      await expect(page.locator("#otp")).toBeVisible();
      await checkPage(page, info, theme, "second-factor", violations);
      // Finish the sign-in so the next test starts from a known state.
      await page.fill("#otp", await freshOtp(p.tenantAdmin));
      await page.click("#kc-login");
      await completeKeycloakSignIn(page, p.tenantAdmin);
      // The sign-in returns as soon as Keycloak is left; let the console finish
      // loading its landing page (Fleet, F-10), so nothing of it is still in
      // flight when the logout page opens.
      await expect(page.getByRole("heading", { level: 1, name: "Fleet" })).toBeVisible();

      // With Keycloak's session open, its logout asks for confirmation (§5).
      const origin = new URL(info.project.use.baseURL ?? "").origin;
      await page.goto(
        `/auth/realms/humanagi/protocol/openid-connect/logout?client_id=humanagi-console&post_logout_redirect_uri=${encodeURIComponent(`${origin}/signed-out`)}`,
      );
      await expect(page.locator("#kc-logout")).toBeVisible();
      await checkPage(page, info, theme, "sign-out-confirmation", violations);
      await page.context().close();
    });

    test("an error: an unknown client", async ({ browser }, info) => {
      const page = await themedPage(browser, info, theme);
      const violations = await watched(page, info);
      await page.goto(
        "/auth/realms/humanagi/protocol/openid-connect/auth?client_id=no-such-client&response_type=code&redirect_uri=x",
      );
      await expect(page.locator("#kc-page-title")).toBeVisible();
      await checkPage(page, info, theme, "error", violations);
      await page.context().close();
    });

    test("a page that has expired: a used form sent again", async ({ browser }, info) => {
      const page = await themedPage(browser, info, theme);
      const violations = await watched(page, info);
      await page.goto(`/v1/auth/login?intent=auto&login_hint=${encodeURIComponent(SHOWN_EMAIL)}`);
      await expect(page.locator("#password")).toBeVisible();
      const html = await page.content();
      const action = /action="([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&") ?? "";
      await page.fill("#password", "not-the-password");
      await page.click("#kc-login");
      await expect(page.getByText("The email or password is not right.")).toBeVisible();
      // The first form's action again: its execution is no longer the current one.
      await page.goto(action);
      await expect(page.locator("#kc-page-title")).toBeVisible();
      await checkPage(page, info, theme, "page-expired", violations);
      await page.context().close();
    });

    test("too many wrong passwords: the person is locked out for a while", async ({
      browser,
    }, info) => {
      const page = await themedPage(browser, info, theme);
      const violations = await watched(page, info);
      const { issued } = newPerson(`pages-lock-${theme}`);
      await page.goto(issued.link);
      for (let i = 0; i < 6; i += 1) {
        await page.fill("#password", `wrong-${i}`);
        await page.click("#kc-login");
        await expect(page.getByText("The email or password is not right.")).toBeVisible();
        // Keycloak's quick-login check: failures less than a second apart count as an attack.
        await page.waitForTimeout(1_100);
      }
      // The one-time code itself is now refused too, with the same message.
      await page.fill("#password", issued.code);
      await page.click("#kc-login");
      await expect(page.getByText("The email or password is not right.")).toBeVisible();
      await checkPage(page, info, theme, "locked-out", violations);
      await page.context().close();
    });
  });
}
