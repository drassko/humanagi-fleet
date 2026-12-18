/**
 * The shell by keyboard alone (F-02, Goal 5; plan item 63). These tests use
 * the operator persona, which lands on Fleet (F-10): the burger button and the
 * avatar menu come before the page in the Tab order; per-persona
 * nav items are tested in registry.test.ts, and the F-31 pages in
 * sites.spec.ts and users.spec.ts.
 */
import { answerFleetApi } from "../support/fleet";
import { answerMe, expect, test } from "../support/me";

test.beforeEach(async ({ page }) => {
  await answerFleetApi(page);
  await answerMe(page, "operator");
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Fleet" })).toBeFocused();
});

test("the burger button and the avatar menu are reachable with Tab", async ({ page }) => {
  // From the top of the document: the focused heading is followed by the page's own controls.
  await page.evaluate(() => {
    document.body.tabIndex = -1;
    document.body.focus();
  });
  const reached: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press("Tab");
    reached.push(
      await page.evaluate(
        () =>
          document.activeElement?.getAttribute("aria-label") ??
          document.activeElement?.textContent ??
          "",
      ),
    );
  }
  expect(reached).toContain("Collapse menu");
  expect(reached.some((name) => name.includes("account menu for Omar Operator"))).toBe(true);
});

test("every avatar menu item is reachable with the arrow keys", async ({ page }) => {
  await page.getByRole("button", { name: /account menu/ }).focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const names: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    names.push(await page.evaluate(() => document.activeElement?.textContent?.trim() ?? ""));
    await page.keyboard.press("ArrowDown");
  }
  expect(names).toEqual(["Dark", "Light", "Sign out"]);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
});

test("the burger button toggles with Enter and with Space", async ({ page }) => {
  const nav = page.getByRole("navigation", { name: "Main" });
  const burger = nav.getByRole("button", { name: /menu$/ });
  await burger.focus();
  await page.keyboard.press("Enter");
  await expect(burger).toHaveAttribute("aria-expanded", "false");
  await expect(burger).toHaveAccessibleName("Expand menu");
  await page.keyboard.press("Space");
  await expect(burger).toHaveAttribute("aria-expanded", "true");
  await expect(burger).toHaveAccessibleName("Collapse menu");
});

test("focus moves to the page heading after a change of state", async ({ page }) => {
  await page.getByRole("button", { name: /account menu/ }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Sign out" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "You're signed out" })).toBeFocused();

  await page.goto("/no/such/page");
  await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeFocused();
  await page.getByRole("button", { name: "Go to the landing page" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Fleet" })).toBeFocused();
});
