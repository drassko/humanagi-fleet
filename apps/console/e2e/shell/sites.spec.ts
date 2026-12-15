/**
 * The Sites page against stubbed routes, in both themes, with axe (F-31,
 * plan item 28).
 */
import { answerPeopleApi } from "../support/people";
import { answerMe, expect, expectAccessible, test, THEMES } from "../support/me";

for (const theme of THEMES) {
  test.describe(`the Sites page in ${theme}`, () => {
    test.use({ theme });

    test("a tenant admin sees the sites and the add dialog, accessibly", async ({ page }) => {
      await answerMe(page, "tenant-admin");
      await answerPeopleApi(page);
      await page.goto("/sites");
      await expect(page.getByRole("cell", { name: "Plant North", exact: true })).toBeVisible();
      await expectAccessible(page);
      await page.getByRole("button", { name: "Add a site" }).click();
      await expect(page.getByRole("dialog", { name: "Add a site" })).toBeVisible();
      await expectAccessible(page);
    });

    test("a site manager has no Add button", async ({ page }) => {
      await answerMe(page, "site-manager");
      await answerPeopleApi(page);
      await page.goto("/sites");
      await expect(page.getByRole("cell", { name: "Plant North", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Add a site" })).toHaveCount(0);
    });
  });
}
