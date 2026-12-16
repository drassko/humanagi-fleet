/**
 * The Tenants page against stubbed routes, in both themes, with axe (F-39,
 * plan item 39).
 */
import { answerMe, expect, expectAccessible, test, THEMES } from "../support/me";
import { answerTenantsApi, CREATED } from "../support/tenants";

for (const theme of THEMES) {
  test.describe(`the Tenants page in ${theme}`, () => {
    test.use({ theme });

    test("the super admin lists tenants and creates one, accessibly", async ({ page }) => {
      await answerMe(page, "super-admin");
      await answerTenantsApi(page);
      await page.goto("/");
      await page
        .getByRole("navigation", { name: "Main" })
        .getByRole("link", { name: "Tenants" })
        .click();
      await expect(page.getByRole("cell", { name: "Alpha Plant", exact: true })).toBeVisible();
      await expect(page.getByText("Setting up", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Re-invite first admin" })).toBeVisible();
      await expectAccessible(page);

      await page.getByRole("button", { name: "Create tenant" }).click();
      const dialog = page.getByRole("dialog", { name: "Create a tenant" });
      await expect(dialog).toBeVisible();
      await expectAccessible(page);
      await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("New Plant");
      await dialog.getByRole("textbox", { name: "Alias" }).fill("new-plant");
      await dialog.getByRole("textbox", { name: "Email domains" }).fill("new.example.test");
      await dialog
        .getByRole("textbox", { name: "First admin's email" })
        .fill("ana@new.example.test");
      await dialog.getByRole("textbox", { name: "First name" }).fill("Ana");
      await dialog.getByRole("textbox", { name: "Last name" }).fill("Admin");
      await dialog.getByRole("button", { name: "Create tenant" }).click();
      await expect(page.getByRole("textbox", { name: "One-time code" })).toHaveValue(CREATED.code);
      await expectAccessible(page);
    });

    test("the re-invite dialog is accessible", async ({ page }) => {
      await answerMe(page, "super-admin");
      await answerTenantsApi(page);
      await page.goto("/tenants");
      await page.getByRole("button", { name: "Re-invite first admin" }).click();
      await expect(
        page.getByRole("dialog", { name: "Re-invite the first admin of Beta Plant" }),
      ).toBeVisible();
      await expectAccessible(page);
    });

    test("a tenant admin does not see Tenants in the navigation", async ({ page }) => {
      await answerMe(page, "tenant-admin");
      await page.goto("/");
      await expect(
        page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Tenants" }),
      ).toHaveCount(0);
    });
  });
}
