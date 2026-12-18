/**
 * Every error and access state on the production build, in both themes, with
 * axe (F-02, Goal 5; plan item 63).
 */
import { answerFleetApi } from "../support/fleet";
import { answerMe, expect, expectAccessible, test, THEMES } from "../support/me";

for (const theme of THEMES) {
  test.describe(`${theme} theme`, () => {
    test.use({ theme });

    // F-10: every tenant role views the fleet, so Fleet is the landing page.
    test("the landing page for a tenant persona is Fleet", async ({ page }) => {
      await answerFleetApi(page);
      await answerMe(page, "operator");
      await page.goto("/");
      await expect(page.getByRole("heading", { level: 1, name: "Fleet" })).toBeVisible();
      await expect(page).toHaveURL(/\/fleet$/);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expectAccessible(page);
    });

    test("No access for a member with no grants", async ({ page }) => {
      await answerMe(page, "no-grants");
      await page.goto("/");
      await expect(page.getByRole("heading", { level: 1, name: "No access" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
      await expectAccessible(page);
    });

    test("Can't load with a request ID, without a countdown for a 500", async ({ page }) => {
      await answerMe(page, {
        status: 500,
        requestId: "req-500-abc",
        problem: { title: "Internal error" },
      });
      await page.goto("/");
      await expect(
        page.getByRole("heading", { level: 1, name: "Can't load your account" }),
      ).toBeVisible();
      await expect(page.getByText("req-500-abc")).toBeVisible();
      await expect(page.getByText(/Retrying in/)).toHaveCount(0);
      await expectAccessible(page);
    });

    test("Can't load without a request ID and no countdown for a 400", async ({ page }) => {
      await answerMe(page, { status: 400, problem: { title: "Bad request" } });
      await page.goto("/");
      await expect(page.getByText("Bad request")).toBeVisible();
      await expect(page.getByText("Request ID")).toHaveCount(0);
      await expect(page.getByText(/Retrying in/)).toHaveCount(0);
      await expectAccessible(page);
    });

    test("a countdown for a 503", async ({ page }) => {
      await answerMe(page, { status: 503, problem: { title: "API unavailable" } });
      await page.goto("/");
      await expect(page.getByText(/Retrying in \d+ s/)).toBeVisible();
      await expectAccessible(page);
    });

    test("a countdown for a network error", async ({ page }) => {
      await answerMe(page, { networkError: true });
      await page.goto("/");
      await expect(page.getByText("The console could not reach the server.")).toBeVisible();
      await expect(page.getByText(/Retrying in \d+ s/)).toBeVisible();
    });

    test("a successful retry does a full page load", async ({ page }) => {
      await answerMe(page, { status: 503, problem: { title: "API unavailable" } });
      await page.goto("/");
      await page.evaluate(() => {
        (window as unknown as { __beforeRetry: boolean }).__beforeRetry = true;
      });
      await answerFleetApi(page);
      await answerMe(page, "operator");
      const loaded = page.waitForEvent("load");
      await page.getByRole("button", { name: "Retry now" }).click();
      await loaded;
      await expect(page.getByRole("heading", { level: 1, name: "Fleet" })).toBeVisible();
      // A new document: the marker set before the retry is gone.
      expect(await page.evaluate(() => "__beforeRetry" in window)).toBe(false);
    });

    test("Not found for an unknown path, inside the shell", async ({ page }) => {
      await answerMe(page, "operator");
      await page.goto("/no/such/page");
      await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
      await expectAccessible(page);
    });

    test("Signed out when there is no session (401), with both sign-ins", async ({ page }) => {
      await answerMe(page, { status: 401, problem: { title: "Sign-in required" } });
      await page.goto("/fleet");
      await expect(
        page.getByRole("heading", { level: 1, name: "You're signed out" }),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Sign in to the platform" })).toBeVisible();
      await expect(page).toHaveURL(/\/fleet$/);
      await expectAccessible(page);
    });

    test("No access for a refused sign-in, with its reason", async ({ page }) => {
      await answerMe(page, { status: 401 });
      await page.goto("/no-access?reason=no_membership");
      await expect(page.getByRole("heading", { level: 1, name: "No access" })).toBeVisible();
      await expect(page.getByText("You don't have access to this organization yet.")).toBeVisible();
      await expect(page.getByRole("button", { name: "Sign in again" })).toBeVisible();
      await expectAccessible(page);
    });

    test("Signed out after Sign out", async ({ page }) => {
      await answerMe(page, "operator");
      await page.goto("/");
      await page.getByRole("button", { name: /account menu for Omar Operator/ }).click();
      await page.getByRole("menuitem", { name: "Sign out" }).click();
      await expect(
        page.getByRole("heading", { level: 1, name: "You're signed out" }),
      ).toBeVisible();
      await expect(page).toHaveURL(/\/signed-out$/);
      await expectAccessible(page);
    });
  });
}
