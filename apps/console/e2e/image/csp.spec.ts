/**
 * No Content Security Policy violation and no request to another origin while
 * the scripted flows run on the Nginx image (F-02, Goal 7; plan item 64).
 * F-31 added the Sites and Users pages, so the flows also hover a nav tooltip
 * with the nav collapsed.
 */
import { answerMe, expect, test, watchPage } from "../support/me";
import { answerPeopleApi } from "../support/people";

const PERSONAS = [
  { id: "tenant-admin", name: "Tara Admin" },
  { id: "super-admin", name: "Sue Super" },
];

for (const persona of PERSONAS) {
  test(`the scripted flows as ${persona.id}`, async ({ page, baseURL }) => {
    const watch = await watchPage(page, new URL(baseURL ?? "").origin);
    await answerMe(page, persona.id);
    await answerPeopleApi(page);
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    // Avatar menu: change theme through the Theme radio group, both ways. A
    // radio choice keeps the menu open.
    await page
      .getByRole("button", { name: new RegExp(`account menu for ${persona.name}`) })
      .click();
    for (const theme of ["Light", "Dark"]) {
      await page.getByRole("menuitemradio", { name: theme }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme.toLowerCase());
    }
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toBeHidden();

    // Collapse and expand the nav.
    const nav = page.getByRole("navigation", { name: "Main" });
    await nav.getByRole("button", { name: "Collapse menu" }).click();
    if (persona.id === "tenant-admin") {
      // A collapsed nav shows each item's label in a tooltip popup, outside the nav.
      const labels = page.getByText("Users and roles", { exact: true });
      const before = await labels.count();
      await nav.getByRole("link", { name: "Users and roles" }).hover();
      await expect.poll(() => labels.count(), { timeout: 3000 }).toBeGreaterThan(before);
    }
    await nav.getByRole("button", { name: "Expand menu" }).click();
    await expect(nav.getByRole("button", { name: "Collapse menu" })).toBeVisible();

    // An unknown path.
    await page.goto("/no/such/page");
    await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();

    expect(await watch.violations()).toEqual([]);
    expect(watch.otherOrigins).toEqual([]);
  });
}
