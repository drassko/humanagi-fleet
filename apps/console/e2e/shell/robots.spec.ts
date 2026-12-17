/**
 * The Robots page against stubbed routes, in both themes, with axe (F-07,
 * plan item 36): every certificate state, the register and token dialogs, the
 * retire confirmation, and what a site manager may not do.
 */
import { answerPeopleApi } from "../support/people";
import { answerMe, expect, expectAccessible, test, THEMES } from "../support/me";
import { answerRobotsApi } from "../support/robots";

for (const theme of THEMES) {
  test.describe(`the Robots page in ${theme}`, () => {
    test.use({ theme });

    test("a tenant admin sees every certificate state and the dialogs, accessibly", async ({
      page,
    }) => {
      await answerMe(page, "tenant-admin");
      await answerPeopleApi(page);
      await answerRobotsApi(page);
      await page.goto("/robots");
      await expect(page.getByRole("cell", { name: "Q-07", exact: true })).toBeVisible();
      for (const word of [
        "Valid",
        "Expires in 6 days",
        "Not enrolled",
        "Token issued",
        "Revoked",
        "Expired",
      ]) {
        await expect(page.getByText(word, { exact: false }).first()).toBeVisible();
      }
      await expectAccessible(page);

      await page.getByRole("button", { name: "Register robot" }).click();
      await expect(
        page.getByRole("dialog", { name: "Register a robot at Plant North" }),
      ).toBeVisible();
      await expectAccessible(page);
      await page.getByRole("button", { name: "Cancel" }).click();

      await page.getByRole("button", { name: "Actions for Q-09" }).click();
      await page.getByRole("menuitem", { name: "Issue enrollment token" }).click();
      await expect(page.getByRole("dialog", { name: "Enrollment token for Q-09" })).toBeVisible();
      await expectAccessible(page);
      await page.getByRole("button", { name: "Done" }).click();

      await page.getByRole("button", { name: "Actions for Q-07" }).click();
      await page.getByRole("menuitem", { name: "Retire Q-07" }).click();
      await expect(
        page.getByText("its serial number and name are freed", { exact: false }),
      ).toBeVisible();
      await expectAccessible(page);
    });

    test("a site manager has no token actions", async ({ page }) => {
      await answerMe(page, "site-manager");
      await answerPeopleApi(page);
      await answerRobotsApi(page);
      await page.goto("/robots");
      await expect(page.getByRole("cell", { name: "Q-09", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Actions for Q-09" }).click();
      await expect(page.getByRole("menuitem", { name: "Retire Q-09" })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Issue enrollment token" })).toHaveCount(0);
    });
  });
}
