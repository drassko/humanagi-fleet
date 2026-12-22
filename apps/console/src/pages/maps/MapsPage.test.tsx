// Synthetic test data: not real tenants, sites or maps (CLAUDE.md §5.2).
/**
 * The Maps page by role and theme (F-13 plan P6, design §10): the site picker,
 * the current version with its grid, warnings and edge lists, every Map with
 * its versions, make-current and the exports; what each role sees; axe.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { expectNoAxeViolations } from "../../test/axe";
import { problem, stubApi } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import { MAP_LIST, SITE_A, SITE_B, SITES, VERSION_2 } from "./fixtures/synthetic/maps";

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

function routes(extra: Parameters<typeof stubApi>[0] = {}) {
  return stubApi({
    "GET /v1/sites": () => ({ body: SITES }),
    [`GET /v1/sites/${SITE_A}/maps`]: () => ({ body: MAP_LIST }),
    [`GET /v1/sites/${SITE_A}/map-versions/2`]: () => ({ body: VERSION_2 }),
    [`GET /v1/sites/${SITE_B}/maps`]: () => ({ body: { currentMapId: null, maps: [] } }),
    ...extra,
  });
}

let clicked: string[] = [];
beforeEach(() => {
  clicked = [];
  // Downloads open a signed link; the test records it instead of navigating.
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clicked.push(this.getAttribute("href") ?? "");
  });
});

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the Maps page (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("asks for a site first", async () => {
      routes();
      renderApp({ path: "/maps", me: persona("tenant-admin"), features: productionFeatures });
      await expect.element(page.getByRole("heading", { name: "Maps" })).toBeVisible();
      await expect
        .element(page.getByText("Choose a site to see its maps", { exact: false }))
        .toBeVisible();
      await expectNoAxeViolations();
    });

    it("shows a tenant admin the current version, its grid, warnings and edges, and every action", async () => {
      routes();
      renderApp({
        path: `/maps/${SITE_A}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      await expect
        .element(page.getByRole("heading", { name: "Current map · version 2" }))
        .toBeVisible();
      await expect.element(page.getByText("plant-north.pcd")).toBeVisible();
      await expect.element(page.getByText("ab".repeat(32))).toBeVisible();
      await expect.element(page.getByText("38 nodes · 48 edges")).toBeVisible();
      await expect
        .element(
          page.getByRole("img", { name: /Display grid of version 2: 1743 × 2379 cells of 0.05 m/ }),
        )
        .toBeVisible();
      await expect.element(page.getByText("identity_missing")).toBeVisible();
      await expect.element(page.getByText("(nodes 12, 13)")).toBeVisible();
      await expect.element(page.getByText("0–1")).toBeVisible();
      await expect.element(page.getByText("1–2 at 0.5")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Import map" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Export pose graph" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Export point cloud" })).toBeVisible();
      // Version 1 may be made current again; version 2 is current.
      await expect.element(page.getByRole("button", { name: "Make current" })).toBeVisible();
      await expect.element(page.getByText("Replaced map")).toBeVisible();
      // 24-hour time in the site's timezone (Europe/Skopje, UTC+1).
      await expect.element(page.getByText("22 Dec 2026, 09:30")).toBeVisible();
      await expectNoAxeViolations();
    });

    it("shows a viewer the maps and the graph export only", async () => {
      routes();
      renderApp({ path: `/maps/${SITE_A}`, me: persona("viewer"), features: productionFeatures });
      await expect
        .element(page.getByRole("heading", { name: "Current map · version 2" }))
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Export pose graph" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Import map" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Export point cloud" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Make current" }))
        .not.toBeInTheDocument();
      await expectNoAxeViolations();
    });

    it("says a site has no map yet", async () => {
      routes();
      renderApp({
        path: `/maps/${SITE_B}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      await expect
        .element(page.getByText("Plant South has no map yet.", { exact: false }))
        .toBeVisible();
    });
  });
}

describe("the Maps page's actions", () => {
  it("exports both files through their signed links", async () => {
    routes({
      [`GET /v1/sites/${SITE_A}/map-versions/2/export/graph`]: () => ({
        body: { url: "/files/g.json?sig" },
      }),
      [`POST /v1/sites/${SITE_A}/map-versions/2/export/cloud`]: () => ({
        body: { url: "/files/b.pcd?sig" },
      }),
    });
    renderApp({
      path: `/maps/${SITE_A}`,
      me: persona("tenant-admin"),
      features: productionFeatures,
    });
    await page.getByRole("button", { name: "Export pose graph" }).click();
    await vi.waitFor(() => expect(clicked).toEqual(["/files/g.json?sig"]));
    await page.getByRole("button", { name: "Export point cloud" }).click();
    await vi.waitFor(() => expect(clicked).toEqual(["/files/g.json?sig", "/files/b.pcd?sig"]));
  });

  it("makes version 1 current after a confirmation, then reloads", async () => {
    const api = routes({
      [`POST /v1/sites/${SITE_A}/map-versions/1/make-current`]: () => ({ body: { number: 3 } }),
    });
    renderApp({
      path: `/maps/${SITE_A}`,
      me: persona("tenant-admin"),
      features: productionFeatures,
    });
    await page.getByRole("button", { name: "Make current" }).click();
    await expect
      .element(page.getByRole("alertdialog", { name: "Make version 1 current?" }))
      .toBeVisible();
    await expectNoAxeViolations();
    await page.getByRole("button", { name: "Make version 1 current" }).click();
    await vi.waitFor(() =>
      expect(
        api.calls.some(
          (c) => c.method === "POST" && c.path.endsWith("/map-versions/1/make-current"),
        ),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(api.calls.filter((c) => c.path === `/v1/sites/${SITE_A}/maps`).length).toBeGreaterThan(
        1,
      ),
    );
  });

  it("keeps the confirmation open with the reason when an import is in flight", async () => {
    routes({
      [`POST /v1/sites/${SITE_A}/map-versions/1/make-current`]: () =>
        problem("import-in-progress", 409),
    });
    renderApp({
      path: `/maps/${SITE_A}`,
      me: persona("tenant-admin"),
      features: productionFeatures,
    });
    await page.getByRole("button", { name: "Make current" }).click();
    await page.getByRole("button", { name: "Make version 1 current" }).click();
    await expect
      .element(page.getByText("Another import of this site is in progress.", { exact: false }))
      .toBeVisible();
  });
});
