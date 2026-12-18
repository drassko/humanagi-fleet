/**
 * No theme flash (F-02, Goal 2; plan item 63). An init script observes
 * data-theme on <html> before any page script runs, recording each value and
 * whether <body> existed yet. The parser's own attribute is not a mutation, so
 * the test requires the stored theme to be set before <body> exists — before
 * anything can be drawn — and no other value to appear afterwards.
 */
import type { Page } from "@playwright/test";
import { answerFleetApi } from "../support/fleet";
import { answerMe, expect, test } from "../support/me";

interface Seen {
  value: string | null;
  beforeBody: boolean;
}

async function expectOnlyTheme(page: Page, theme: string) {
  const seen = await page.evaluate(() => (window as unknown as { __themes: Seen[] }).__themes);
  expect(seen.length, "the stored theme was never applied by theme-init.js").toBeGreaterThan(0);
  expect(seen[0], "the stored theme must be set before <body> exists").toEqual({
    value: theme,
    beforeBody: true,
  });
  expect(new Set(seen.map((s) => s.value))).toEqual(new Set([theme]));
}

test.use({ theme: "light" });

test("only the stored theme appears on <html>, also after a reload", async ({ page }) => {
  await page.addInitScript(() => {
    const seen: { value: string | null; beforeBody: boolean }[] = [];
    (window as unknown as { __themes: typeof seen }).__themes = seen;
    new MutationObserver((records) => {
      for (const record of records) {
        if (record.target === document.documentElement)
          seen.push({
            value: document.documentElement.getAttribute("data-theme"),
            beforeBody: document.body === null,
          });
      }
    }).observe(document, {
      attributes: true,
      attributeFilter: ["data-theme"],
      subtree: true,
    });
  });
  await answerFleetApi(page);
  await answerMe(page, "operator");

  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Fleet" })).toBeVisible();
  await expectOnlyTheme(page, "light");

  // Switch to dark through the avatar menu; after a reload only dark appears.
  await page.getByRole("button", { name: /account menu/ }).click();
  await page.getByRole("menuitemradio", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Fleet" })).toBeVisible();
  await expectOnlyTheme(page, "dark");
});
