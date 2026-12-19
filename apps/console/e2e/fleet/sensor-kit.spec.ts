// Synthetic test data (CLAUDE.md §5.2): robots and sensor kits registered for the stack run's synthetic tenant.
/**
 * The robot page's sensor kit panel on the dev stack (F-11, plan item 25): the
 * dev-fleet container registers three robots with `--kits`, so the first two
 * hold a kit and the tenant holds a spare one. The tenant admin attaches the
 * spare kit to the third robot and detaches it again, in both themes, with axe.
 */
import type { Page } from "@playwright/test";
import { statePath } from "../auth/stack";
import { expect, expectAccessible, test, THEMES } from "../support/me";
import { registerRobots, type Registered } from "./support";

test.use({ storageState: statePath("tenantAdmin") });
test.describe.configure({ mode: "serial" });

const SPARE = /^Attach DEV \S+ spare$/;

let robots: Registered[] = [];

test.beforeAll(() => {
  robots = registerRobots(3, "SKIT", { kits: true });
});

async function openRobot(page: Page, name: string): Promise<void> {
  await page.goto("/fleet");
  await page.getByRole("link", { name: new RegExp(name) }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
}

/** The account menu's theme choice; it is stored on the server, so each test sets it. */
async function useTheme(page: Page, label: "Dark" | "Light") {
  await page.getByRole("button", { name: /account menu for/ }).click();
  await page.getByRole("menuitemradio", { name: label }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", label.toLowerCase());
}

test("a robot registered with a kit shows its slots", async ({ page }) => {
  const [first] = robots;
  if (first === undefined) throw new Error("no robot registered");
  await openRobot(page, first.name);
  await expect(page.getByText(new RegExp(`DEV \\S+ ${first.name}`))).toBeVisible();
  await expect(page.getByText("Sensor kit: none attached")).toHaveCount(0);
});

for (const theme of THEMES) {
  test(`the tenant admin attaches and detaches the spare kit (${theme})`, async ({ page }) => {
    const last = robots[2];
    if (last === undefined) throw new Error("no robot registered");
    await openRobot(page, last.name);
    try {
      await useTheme(page, theme === "light" ? "Light" : "Dark");
      // A run that failed half way may have left the spare kit attached.
      const detach = page.getByRole("button", { name: "Detach sensor kit" });
      if (await detach.isVisible()) {
        await detach.click();
        await page.getByRole("alertdialog").getByRole("button", { name: "Detach the kit" }).click();
      }
      await expect(page.getByText("Sensor kit: none attached")).toBeVisible();
      await expectAccessible(page);

      await page.getByRole("button", { name: "Attach sensor kit" }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("button", { name: SPARE })).toBeVisible();
      await expectAccessible(page);
      await dialog.getByRole("button", { name: SPARE }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByText(/^DEV \S+ spare$/)).toBeVisible();
      await expect(page.getByText("Sensor kit: none attached")).toHaveCount(0);
      await expectAccessible(page);

      await page.getByRole("button", { name: "Detach sensor kit" }).click();
      const confirm = page.getByRole("alertdialog");
      await expect(confirm).toContainText(`Detach the sensor kit from ${last.name}?`);
      await expectAccessible(page);
      await confirm.getByRole("button", { name: "Detach the kit" }).click();
      await expect(page.getByText("Sensor kit: none attached")).toBeVisible();
    } finally {
      // The theme is the tenant admin's stored setting: the other specs expect dark.
      if (theme === "light") await useTheme(page, "Dark");
    }
  });
}
