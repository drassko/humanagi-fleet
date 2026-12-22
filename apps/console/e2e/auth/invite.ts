// Synthetic test data (CLAUDE.md §5.2): people and sites under stack.example.test; not real data.
/**
 * The console's own steps for adding a site and inviting a person, shared by
 * the onboarding spec and the global setup (F-13 plan P6 moved them here from
 * onboarding.spec.ts).
 */
import { expect, type Page } from "@playwright/test";

export async function addSite(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "Add a site" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a site" });
  await dialog.getByRole("textbox", { name: "Name" }).fill(name);
  await dialog.getByRole("combobox", { name: "Timezone" }).fill("Europe/Skop");
  await page.getByRole("option", { name: "Europe/Skopje" }).click();
  await dialog.getByRole("button", { name: "Add site" }).click();
  await expect(page.getByRole("cell", { name, exact: true })).toBeVisible();
}

/** Fills the invite dialog and answers the link and code it shows once. */
export async function invite(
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
    // A tenant admin chooses among several sites ("Sites", all sites by
    // default); a site manager picks one of theirs ("Site").
    const several = dialog.getByRole("combobox", { name: "Sites", exact: true });
    if ((await several.count()) > 0) {
      await several.click();
      await page.getByRole("option", { name: "All sites, including future sites" }).click();
      await page.getByRole("option", { name: who.site, exact: true }).click();
      await page.keyboard.press("Escape");
    } else {
      await dialog.getByRole("combobox", { name: "Site", exact: true }).click();
      await page.getByRole("option", { name: who.site, exact: true }).click();
    }
  }
  await dialog.getByRole("button", { name: "Send invitation" }).click();
  const result = page.getByRole("dialog", { name: /^Invitation for/ });
  const link = await result.getByRole("textbox", { name: "Invitation link" }).inputValue();
  const code = await result.getByRole("textbox", { name: "One-time code" }).inputValue();
  await result.getByRole("button", { name: "Done" }).click();
  return { link, code };
}
