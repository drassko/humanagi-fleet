import { Building2, Landmark } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { personaById } from "../dev/fixtures/synthetic/personas";
import { renderApp, unmountApp } from "../test/render-app";
import { NoPersonaChosen } from "./dev-hooks";
import type { FeatureDescriptor } from "./feature";
import { MeLoadError } from "./me";

afterEach(unmountApp);

function persona(id: string) {
  const found = personaById(id);
  if (found === undefined) throw new Error(id);
  return found.me;
}

const nav = () => page.getByRole("navigation", { name: "Main" });

function feature(
  overrides: Partial<FeatureDescriptor> & Pick<FeatureDescriptor, "id" | "path">,
): FeatureDescriptor {
  return {
    capability: "sites.manage",
    nav: { label: overrides.id, icon: Building2, group: "main", order: 1 },
    load: () => Promise.resolve({ default: () => <h1>{overrides.id} page</h1> }),
    ...overrides,
  };
}

describe("the route tree", () => {
  it("/signed-out never loads /v1/me", async () => {
    const source = vi.fn(() => Promise.resolve(persona("tenant-admin")));
    renderApp({ path: "/signed-out", source });
    await expect.element(page.getByRole("heading", { name: "You're signed out" })).toBeVisible();
    expect(source).not.toHaveBeenCalled();
  });

  it("sends a dev load with no persona to Signed out, without a loop", async () => {
    const source = vi.fn(() => Promise.reject(new NoPersonaChosen()));
    renderApp({ path: "/", source });
    await expect.element(page.getByRole("heading", { name: "You're signed out" })).toBeVisible();
    expect(source).toHaveBeenCalledTimes(1);
  });

  it("signs out from No access", async () => {
    renderApp({ path: "/", me: persona("no-membership") });
    await expect.element(page.getByRole("heading", { name: "No access" })).toBeVisible();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.element(page.getByRole("heading", { name: "You're signed out" })).toBeVisible();
  });

  it("signs out from Can't load", async () => {
    const source = () =>
      Promise.reject(new MeLoadError({ title: "Forbidden", transient: false, status: 403 }));
    renderApp({ path: "/", source });
    await expect
      .element(page.getByRole("heading", { name: "Can't load your account" }))
      .toBeVisible();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.element(page.getByRole("heading", { name: "You're signed out" })).toBeVisible();
  });

  it("shows Start inside the shell when nothing is usable", async () => {
    renderApp({ path: "/", me: persona("operator") });
    await expect.element(page.getByRole("heading", { level: 1, name: "Start" })).toBeVisible();
    await expect.element(nav()).toBeVisible();
  });

  it("sends / to the first usable page", async () => {
    renderApp({
      path: "/",
      me: persona("tenant-admin"),
      features: [feature({ id: "sites", path: "/sites" })],
    });
    await expect.element(page.getByRole("heading", { name: "sites page" })).toBeVisible();
  });

  it("renders Not found inside the shell for an unknown path", async () => {
    renderApp({ path: "/no/such/page", me: persona("tenant-admin") });
    await expect
      .element(page.getByRole("heading", { level: 1, name: "Page not found" }))
      .toBeVisible();
    await expect.element(nav()).toBeVisible();
  });

  it("renders Not found inside the shell for a page the person may not use", async () => {
    const tenants = feature({
      id: "tenants",
      path: "/tenants",
      capability: "tenants.manage",
      nav: { label: "Tenants", icon: Landmark, group: "admin", order: 1 },
    });
    const load = vi.spyOn(tenants, "load");
    renderApp({ path: "/tenants", me: persona("tenant-admin"), features: [tenants] });
    await expect
      .element(page.getByRole("heading", { level: 1, name: "Page not found" }))
      .toBeVisible();
    await expect.element(nav()).toBeVisible();
    expect(load).not.toHaveBeenCalled();
  });

  it("explains a page whose code fails to load, inside the shell", async () => {
    const broken = feature({
      id: "broken",
      path: "/broken",
      load: () =>
        Promise.reject(new TypeError("Failed to fetch dynamically imported module: /broken.js")),
    });
    renderApp({ path: "/broken", me: persona("tenant-admin"), features: [broken] });
    await expect.element(page.getByText("This page was updated or couldn't load.")).toBeVisible();
    await expect.element(nav()).toBeVisible();
  });

  it("catches a page that throws, inside the shell", async () => {
    const throwing = feature({
      id: "throwing",
      path: "/throwing",
      load: () =>
        Promise.resolve({
          default: () => {
            throw new Error("render failed");
          },
        }),
    });
    renderApp({ path: "/throwing", me: persona("tenant-admin"), features: [throwing] });
    await expect.element(page.getByText("Something went wrong on this page.")).toBeVisible();
    await expect.element(nav()).toBeVisible();
  });

  it("catches a Shell that throws, as a full page", async () => {
    const BrokenShell = () => {
      throw new Error("shell failed");
    };
    renderApp({ path: "/", me: persona("tenant-admin"), Shell: BrokenShell });
    await expect.element(page.getByText("Something went wrong on this page.")).toBeVisible();
    expect(document.querySelector('nav[aria-label="Main"]')).toBeNull();
  });
});
