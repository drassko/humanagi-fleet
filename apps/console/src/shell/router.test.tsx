import { Building2, Landmark } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { personaById } from "@humanagi/shared/access/fixtures";
import { renderApp, unmountApp } from "../test/render-app";
import { navigation, setLoaded } from "./api";
import { readSettings, SETTINGS_KEY } from "./settings";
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

  it("shows Signed out on a 401 from /v1/me, without a loop or a redirect", async () => {
    const assign = vi.spyOn(navigation, "assign").mockImplementation(() => undefined);
    const source = vi.fn(() =>
      Promise.reject(new MeLoadError({ title: "Sign-in required", transient: false, status: 401 })),
    );
    renderApp({ path: "/fleet", source });
    await expect.element(page.getByRole("heading", { name: "You're signed out" })).toBeVisible();
    expect(source).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Sign in to the platform" }).click();
    expect(assign).toHaveBeenCalledWith(
      expect.stringMatching(/^\/v1\/auth\/login\?intent=platform&/),
    );
    assign.mockRestore();
  });

  it("shows Signed out when the periodic refresh gets a 401", async () => {
    let calls = 0;
    const source = () =>
      (calls += 1) === 1
        ? Promise.resolve(persona("operator"))
        : Promise.reject(
            new MeLoadError({ title: "Sign-in required", transient: false, status: 401 }),
          );
    const { queryClient } = renderApp({ path: "/", source });
    await expect.element(page.getByRole("heading", { name: "Start" })).toBeVisible();
    await queryClient.refetchQueries({ queryKey: ["me"] });
    await expect.element(page.getByRole("heading", { name: "You're signed out" })).toBeVisible();
  });

  it("shows a refused sign-in's reason on /no-access", async () => {
    renderApp({ path: "/no-access?reason=no_organization" });
    await expect.element(page.getByRole("heading", { name: "No access" })).toBeVisible();
    await expect
      .element(page.getByText("This account does not belong to an organization on HumanAGI Fleet."))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Sign in to the platform" }))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Sign in again" })).toBeVisible();
  });

  it("shows a neutral sentence for an unknown reason, and Try again when Keycloak was down", async () => {
    renderApp({ path: "/no-access?reason=<script>" });
    await expect.element(page.getByText("The sign-in did not complete.")).toBeVisible();
    renderApp({ path: "/no-access?reason=idp_unavailable" });
    await expect.element(page.getByRole("button", { name: "Try again" })).toBeVisible();
    expect(document.body.textContent).not.toContain("Sign in to the platform");
  });

  it("signs out through the API, then Keycloak's logout page", async () => {
    const assign = vi.spyOn(navigation, "assign").mockImplementation(() => undefined);
    const fetchSpy = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(Response.json({ logoutUrl: "https://example.test/logout" }));
    setLoaded(null);
    renderApp({ path: "/", me: persona("no-membership") });
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.poll(() => assign.mock.calls.length).toBe(1);
    expect(assign).toHaveBeenCalledWith("https://example.test/logout");
    const logout = fetchSpy.mock.calls.find((call) => call[0] === "/v1/auth/logout");
    expect(logout?.[1]).toMatchObject({
      method: "POST",
      credentials: "same-origin",
    });
    fetchSpy.mockRestore();
    assign.mockRestore();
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

  describe("settings on the server (F-04 §9)", () => {
    const puts = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls
        .filter((c) => c[0] === "/v1/me/settings")
        .map((c) => JSON.parse((c[1] as { body: string }).body) as unknown);

    it("uploads the cached settings once when the person has none saved", async () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: "light", navCollapsed: true }));
      const fetchSpy = vi
        .spyOn(window, "fetch")
        .mockResolvedValue(new Response(null, { status: 204 }));
      renderApp({ path: "/", me: { ...persona("operator"), settings: null } });
      await expect.element(page.getByRole("heading", { name: "Start" })).toBeVisible();
      expect(puts(fetchSpy)).toEqual([{ theme: "light", navCollapsed: true }]);
      fetchSpy.mockRestore();
    });

    it("lets the server's settings win over the cache, without uploading them back", async () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: "dark", navCollapsed: false }));
      const fetchSpy = vi
        .spyOn(window, "fetch")
        .mockResolvedValue(new Response(null, { status: 204 }));
      renderApp({
        path: "/",
        me: { ...persona("operator"), settings: { theme: "light", navCollapsed: true } },
      });
      await expect.element(page.getByRole("heading", { name: "Start" })).toBeVisible();
      expect(document.documentElement.dataset.theme).toBe("light");
      expect(readSettings()).toEqual({ theme: "light", navCollapsed: true });
      await expect.element(page.getByRole("button", { name: "Expand menu" })).toBeVisible();
      expect(puts(fetchSpy)).toEqual([]);

      // A change the person makes is saved, and stays.
      await page.getByRole("button", { name: /account menu/ }).click();
      await page.getByRole("menuitemradio", { name: "Dark" }).click();
      await expect.poll(() => puts(fetchSpy)).toEqual([{ theme: "dark", navCollapsed: true }]);
      expect(document.documentElement.dataset.theme).toBe("dark");
      fetchSpy.mockRestore();
    });
  });
});
