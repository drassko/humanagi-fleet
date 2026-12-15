/**
 * The Users and roles page against stubbed routes, in both themes, with axe
 * (F-31, plan item 28).
 */
import { answerPeopleApi } from "../support/people";
import { answerMe, expect, expectAccessible, test, THEMES } from "../support/me";

for (const theme of THEMES) {
  test.describe(`the Users page in ${theme}`, () => {
    test.use({ theme });

    test("a tenant admin sees people, their state and inviter, accessibly", async ({ page }) => {
      await answerMe(page, "tenant-admin");
      await answerPeopleApi(page);
      await page.goto("/users");
      await expect(page.getByRole("cell", { name: "Ana Invitee", exact: true })).toBeVisible();
      await expect(page.getByText("Tara Admin · joined with a code")).toBeVisible();
      await expect(page.getByText("Suspended", { exact: true })).toBeVisible();
      await expectAccessible(page);
      await page.getByRole("button", { name: "Actions for Bo Viewer" }).click();
      await expect(page.getByRole("menuitem", { name: "Reactivate" })).toBeVisible();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Invite a person" }).click();
      await expect(page.getByRole("dialog", { name: "Invite a person" })).toBeVisible();
      await expectAccessible(page);
    });

    test("a viewer does not see the page in the navigation", async ({ page }) => {
      await answerMe(page, "viewer");
      await page.goto("/");
      await expect(
        page
          .getByRole("navigation", { name: "Main" })
          .getByRole("link", { name: "Users and roles" }),
      ).toHaveCount(0);
    });
  });
}
