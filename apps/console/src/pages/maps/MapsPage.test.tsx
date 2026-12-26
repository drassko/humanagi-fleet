// Synthetic test data: not real tenants, sites or maps (CLAUDE.md §5.2).
/**
 * The Maps page by role and theme (F-13 plan P6, design §10): the site picker,
 * the current version with its grid, warnings and edge lists, every Map with
 * its versions, the exports, the editor link, rollback through the editor and
 * giving a published version to a robot (F-15a); what each role sees; axe.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { expectNoAxeViolations } from "../../test/axe";
import { stubApi } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import {
  MAP_LIST,
  MAP_OLD,
  PERSON,
  SITE_A,
  SITE_B,
  SITES,
  VERSION_2,
} from "./fixtures/synthetic/maps";

const VERSION_1 = { ...VERSION_2, number: 1, mapId: MAP_OLD };
const ROBOT = "5b000000-0000-4000-8000-000000000001";
/** F-15a: the current Map with a published version 3 over imported version 2. */
const PUBLISHED_LIST = {
  ...MAP_LIST,
  maps: [
    {
      ...MAP_LIST.maps[0]!,
      currentVersion: 3,
      versions: [
        {
          number: 3,
          origin: "published",
          note: "Slowed the loading bay",
          createdAt: "2026-12-23T10:00:00.000Z",
          createdBy: PERSON,
        },
        ...MAP_LIST.maps[0]!.versions,
      ],
    },
    MAP_LIST.maps[1]!,
  ],
};
const VERSION_3 = { ...VERSION_2, number: 3, origin: "published" };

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
      await expect.element(page.getByText("1–2 at 0.5 m/s")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Import map" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Export pose graph (for viewing)" }))
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Export point cloud" })).toBeVisible();
      // F-15a: the editor; an imported version is published once before a handover.
      await expect.element(page.getByRole("button", { name: "Edit map" })).toBeVisible();
      await expect
        .element(page.getByText("This version was imported.", { exact: false }))
        .toBeVisible();
      // Version 1 belongs to the replaced Map: no rollback to it.
      await expect
        .element(page.getByRole("button", { name: /Roll back to version/ }))
        .not.toBeInTheDocument();
      await expect.element(page.getByRole("heading", { name: /Map 2 · current/ })).toBeVisible();
      await expect
        .element(page.getByRole("heading", { name: /Map 1 · replaced by Map 2/ }))
        .toBeVisible();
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
      await expect
        .element(page.getByRole("button", { name: "Export pose graph (for viewing)" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Import map" }))
        .not.toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: "Edit map" })).not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Export point cloud" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: /Give to a robot|Download version/ }))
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
  it("shows any version for reading and export, then the current one again", async () => {
    routes({
      [`GET /v1/sites/${SITE_A}/map-versions/1`]: () => ({ body: VERSION_1 }),
      [`GET /v1/sites/${SITE_A}/map-versions/1/export/graph`]: () => ({
        body: { url: "/files/g1.json?sig" },
      }),
    });
    renderApp({ path: `/maps/${SITE_A}`, me: persona("viewer"), features: productionFeatures });
    await page.getByRole("button", { name: "Show version 1" }).click();
    await expect.element(page.getByRole("heading", { name: "Map 1 · version 1" })).toBeVisible();
    await expect
      .element(page.getByText("This version isn't current.", { exact: false }))
      .toBeVisible();
    await page.getByRole("button", { name: "Export pose graph (for viewing)" }).click();
    await vi.waitFor(() => expect(clicked).toEqual(["/files/g1.json?sig"]));
    await expectNoAxeViolations();
    await page.getByRole("button", { name: "Show the current version" }).click();
    await expect
      .element(page.getByRole("heading", { name: "Current map · version 2" }))
      .toBeVisible();
  });

  it("rolls back to an earlier version of the current map through the editor (F-15a §11)", async () => {
    routes({
      [`GET /v1/sites/${SITE_A}/maps`]: () => ({ body: PUBLISHED_LIST }),
      [`GET /v1/sites/${SITE_A}/map-versions/3`]: () => ({ body: VERSION_3 }),
    });
    renderApp({
      path: `/maps/${SITE_A}`,
      me: persona("tenant-admin"),
      features: productionFeatures,
    });
    await page.getByRole("button", { name: "Roll back to version 2" }).click();
    await expect
      .element(page.getByRole("heading", { name: "Edit map · Plant North" }))
      .toBeVisible();
  });

  it("gives the current published version to a robot as a download, and lists versions given (F-15a §9)", async () => {
    const api = routes({
      [`GET /v1/sites/${SITE_A}/maps`]: () => ({ body: PUBLISHED_LIST }),
      [`GET /v1/sites/${SITE_A}/map-versions/3`]: () => ({ body: VERSION_3 }),
      [`GET /v1/sites/${SITE_A}/robots`]: () => ({
        body: { items: [{ id: ROBOT, name: "Q-03" }], nextCursor: null },
      }),
      [`POST /v1/sites/${SITE_A}/map-versions/3/handovers`]: () => ({
        body: { graph: [], next_node_id: 2000 },
      }),
      [`GET /v1/sites/${SITE_A}/handovers/latest`]: () => ({
        body: {
          items: [
            {
              id: "4d000000-0000-4000-8000-000000000001",
              robotId: ROBOT,
              versionNumber: 3,
              kind: "export",
              windowStart: 2000,
              createdAt: "2026-12-23T10:00:00.000000Z",
              createdBy: PERSON,
            },
          ],
        },
      }),
    });
    renderApp({
      path: `/maps/${SITE_A}`,
      me: persona("tenant-admin"),
      features: productionFeatures,
    });
    await expect
      .element(page.getByRole("heading", { name: "Version given to each robot" }))
      .toBeVisible();
    await page.getByRole("combobox", { name: "Robot" }).click();
    await page.getByRole("option", { name: "Q-03" }).click();
    await page.getByRole("button", { name: "Download version 3 for the robot" }).click();
    await expect
      .element(page.getByText("map-v3.json is downloaded", { exact: false }))
      .toBeVisible();
    expect(
      api.calls.find((c) => c.path.endsWith("/handovers") && c.method === "POST")?.body,
    ).toEqual({
      robotId: ROBOT,
    });
    await expectNoAxeViolations();
  });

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
    await page.getByRole("button", { name: "Export pose graph (for viewing)" }).click();
    await vi.waitFor(() => expect(clicked).toEqual(["/files/g.json?sig"]));
    await page.getByRole("button", { name: "Export point cloud" }).click();
    await vi.waitFor(() => expect(clicked).toEqual(["/files/g.json?sig", "/files/b.pcd?sig"]));
  });
});
