import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { previewFeatures } from "../dev/preview-features";
import { personaById } from "../dev/fixtures/synthetic/personas";
import { renderApp, unmountApp } from "../test/render-app";
import type { DevHooks } from "./dev-hooks";
import { readSettings, SETTINGS_KEY } from "./settings";
import { SHELL_READY_MARK } from "./Shell";

function persona(id: string) {
  const found = personaById(id);
  if (found === undefined) throw new Error(id);
  return found.me;
}

const accountMenu = () => page.getByRole("button", { name: /account menu for/ });

beforeEach(() => {
  localStorage.removeItem(SETTINGS_KEY);
  document.documentElement.dataset.theme = "dark";
  performance.clearMarks(SHELL_READY_MARK);
});

afterEach(unmountApp);

describe("the shell", () => {
  it("shows the product name and the person's account menu", async () => {
    renderApp({ path: "/", me: persona("operator") });
    await expect.element(page.getByText("HumanAGI Fleet")).toBeVisible();
    await expect.element(accountMenu()).toHaveAccessibleName(/^OO, account menu for Omar Operator/);
  });

  it("offers Theme and Sign out, and no dev items without dev hooks", async () => {
    renderApp({ path: "/", me: persona("operator") });
    await accountMenu().click();
    await expect.element(page.getByRole("menuitemradio", { name: "Light" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    expect(document.body.textContent).not.toContain("Dev persona");
  });

  it("adds the dev items when dev hooks are given", async () => {
    const devHooks: DevHooks = {
      menuItems: (open) => [{ type: "action", id: "dev", label: "Dev persona…", onSelect: open }],
    };
    renderApp({ path: "/", me: persona("operator"), devHooks });
    await accountMenu().click();
    await expect.element(page.getByRole("menuitem", { name: "Dev persona…" })).toBeVisible();
  });

  it("switches the whole page to light and remembers it", async () => {
    renderApp({ path: "/", me: persona("operator") });
    await accountMenu().click();
    await page.getByRole("menuitemradio", { name: "Light" }).click();
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(readSettings().theme).toBe("light");
  });

  it("remembers the collapsed nav", async () => {
    renderApp({ path: "/", me: persona("tenant-admin"), features: previewFeatures });
    await page.getByRole("button", { name: "Collapse menu" }).click();
    await expect.element(page.getByRole("button", { name: "Expand menu" })).toBeVisible();
    expect(readSettings().navCollapsed).toBe(true);
  });

  it("sets the shell-ready mark once", async () => {
    renderApp({ path: "/", me: persona("operator") });
    await expect.element(page.getByRole("heading", { name: "Start" })).toBeVisible();
    await expect.poll(() => performance.getEntriesByName(SHELL_READY_MARK).length).toBe(1);
  });

  it("updates the nav when me changes", async () => {
    const { queryClient } = renderApp({
      path: "/",
      me: persona("super-admin"),
      features: previewFeatures,
    });
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect.element(nav.getByRole("link", { name: "Tenants" })).toBeVisible();
    queryClient.setQueryData(["me"], persona("tenant-admin"));
    await expect.element(nav.getByRole("link", { name: "Sites" })).toBeVisible();
    expect(nav.getByRole("link", { name: "Tenants" }).query()).toBeNull();
  });

  it("stacks the nav above the page on a narrow screen, folded", async () => {
    await page.viewport(390, 844);
    try {
      renderApp({ path: "/", me: persona("tenant-admin"), features: previewFeatures });
      const nav = page.getByRole("navigation", { name: "Main" });
      const burger = page.getByRole("button", { name: "Expand menu" });
      await expect.element(burger).toHaveAttribute("aria-expanded", "false");
      expect(nav.getByRole("link", { name: "Sites" }).query()).toBeNull();
      const navBox = nav.element().getBoundingClientRect();
      const mainBox = page.getByRole("main").element().getBoundingClientRect();
      expect(navBox.width).toBeGreaterThan(380);
      expect(mainBox.top).toBeGreaterThanOrEqual(navBox.bottom - 1);
      await burger.click();
      await expect.element(nav.getByRole("link", { name: "Sites" })).toBeVisible();
      // The narrow fold never touches the desktop setting.
      expect(readSettings().navCollapsed).toBe(false);
    } finally {
      await page.viewport(1280, 800);
    }
  });
});
