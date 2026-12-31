// Synthetic test data: not real tenants, sites, maps or robots (CLAUDE.md §5.2).
/**
 * The live map page in both themes with axe (F-14a plan item 41), deck.gl
 * replaced by a fake: `?robot=` selects the robot; the re-map notice within
 * 24 h of the current Map's first period and not after; the older-api
 * sentence; "No map yet"; without `site`, the first site by name; unchecking
 * a robot hides its marker; the "Not on this map" sentences.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { productionFeatures } from "../../features";
import { expectNoAxeViolations } from "../../test/axe";
import { decks, deckLayer } from "../../test/fake-deck";
import { stubApi } from "../../test/fake-api";
import { fakeLive } from "../../test/fake-live";
import { renderApp, unmountApp } from "../../test/render-app";
import { FLEET_RESPONSE } from "../fleet/fixtures/synthetic/fleet";
import {
  GRAPH,
  mapList,
  NORTH_ROBOTS,
  positions,
  Q05,
  SITE_HQ,
  SITE_NORTH,
  SITES,
  VERSION,
} from "./fixtures/synthetic/live-map";

vi.mock("@deck.gl/core", () => import("../../test/fake-deck").then((m) => m.core));
vi.mock("@deck.gl/layers", () => import("../../test/fake-deck").then((m) => m.layers));

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

function routes(opts: { remappedHoursAgo?: number; noMap?: boolean; layers?: boolean } = {}) {
  const north = `/v1/sites/${SITE_NORTH}`;
  return stubApi({
    "GET /v1/sites": () => ({ body: SITES }),
    "GET /v1/fleet": (_b, url) => {
      const siteId = url.searchParams.get("siteId");
      return {
        body: { ...FLEET_RESPONSE, robots: siteId === SITE_NORTH ? NORTH_ROBOTS : [] },
      };
    },
    [`GET ${north}/maps`]: () => ({
      body:
        opts.noMap === true
          ? { currentMapId: null, periods: [], maps: [] }
          : mapList(opts.remappedHoursAgo ?? 48),
    }),
    [`GET /v1/sites/${SITE_HQ}/maps`]: () => ({
      body: { currentMapId: null, periods: [], maps: [] },
    }),
    [`GET ${north}/map-versions/2`]: () => ({ body: VERSION }),
    [`GET ${north}/map-versions/2/graph`]: () => ({ body: GRAPH }),
    [`GET ${north}/live-map/positions`]: () => ({ body: positions() }),
    // F-15a: the version's zones and notes, and the version given to each robot.
    ...(opts.layers === true
      ? {
          [`GET ${north}/map-versions/2/zones`]: () => ({
            body: {
              items: [
                {
                  id: "7a000000-0000-4000-8000-000000000001",
                  kind: "no_go",
                  geometry: {
                    type: "Polygon",
                    coordinates: [
                      [
                        [0, 0],
                        [1, 0],
                        [1, 1],
                        [0, 0],
                      ],
                    ],
                  },
                  speedLimitMps: null,
                  zMin: null,
                  zMax: null,
                  name: "Pump pit",
                },
              ],
            },
          }),
          [`GET ${north}/map-versions/2/notes`]: () => ({
            body: {
              items: [
                { id: "7c000000-0000-4000-8000-000000000001", x: 1, y: 1, text: "Door sticks" },
              ],
            },
          }),
          // F-15b: one POI on node 1.
          [`GET ${north}/map-versions/2/pois`]: () => ({
            body: {
              items: [
                {
                  poiId: "9e000000-0000-4000-8000-000000000001",
                  nodeId: 1,
                  name: "Pump P-101",
                  sensorPlatformType: null,
                  aim: [],
                  tasks: {},
                },
              ],
            },
          }),
          [`GET ${north}/handovers/latest`]: () => ({
            body: {
              items: [
                {
                  id: "4d000000-0000-4000-8000-000000000001",
                  robotId: Q05,
                  versionNumber: 2,
                  kind: "export",
                  windowStart: 2000,
                  createdAt: "2026-12-23T10:00:00.000000Z",
                  createdBy: "5e000000-0000-4000-8000-000000000001",
                },
              ],
            },
          }),
        }
      : {}),
  });
}

/** Renders the page with a live client whose server has `features`. */
async function open(path: string, features: string[] = ["positions"], who = "operator") {
  const live = fakeLive();
  const app = renderApp({ path, me: persona(who), features: productionFeatures, live });
  await expect.poll(() => live.clients.length).toBeGreaterThan(0);
  live.last().ready(features);
  return app;
}

afterEach(() => {
  unmountApp();
  decks.length = 0;
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the live map (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("selects the robot of ?robot= and shows its popover", async () => {
      routes();
      await open(`/live-map?site=${SITE_NORTH}&robot=${Q05}`);
      const popover = page.getByRole("dialog", { name: "Q-05 on the map" });
      await expect.element(popover).toBeVisible();
      await expect.element(popover.getByText("x 3.25 m · y -1.50 m")).toBeVisible();
      await expect.element(popover.getByText("90°")).toBeVisible();
      await expect.element(popover.getByText("42 % · Low")).toBeVisible();
      await expect
        .element(popover.getByText("Map 2 · v2 (assumed — the robot does not report its map)"))
        .toBeVisible();
      await expect.element(popover.getByRole("link", { name: "Open robot" })).toBeVisible();
      await expect.element(page.getByRole("status").getByText("Live")).toBeVisible();
      await expectNoAxeViolations();
    });

    it("draws the version's zones, notes and POIs with their table twin, and shows the version given (F-15a, F-15b)", async () => {
      routes({ layers: true });
      await open(`/live-map?site=${SITE_NORTH}&robot=${Q05}`);
      const popover = page.getByRole("dialog", { name: "Q-05 on the map" });
      await expect.element(popover.getByText("v2", { exact: true })).toBeVisible();
      await vi.waitFor(() => expect(deckLayer("zones")?.props.data).toHaveLength(1));
      const layers = page.getByRole("region", { name: "Map layers" });
      await expect.element(layers.getByText("Pump pit")).toBeVisible();
      await layers.getByRole("tab", { name: /Notes/ }).click();
      await expect.element(layers.getByText("Door sticks")).toBeVisible();
      // F-15b: the POI at its node, and its row in the POIs tab.
      await vi.waitFor(() =>
        expect(deckLayer("pois")?.props.data).toEqual([
          { id: "9e000000-0000-4000-8000-000000000001", name: "Pump P-101", nodeId: 1, x: 6, y: 0 },
        ]),
      );
      await layers.getByRole("tab", { name: /POIs/ }).click();
      await expect.element(layers.getByText("Pump P-101")).toBeVisible();
      await expectNoAxeViolations();
    });

    it("lists the robots not on this map with their sentences", async () => {
      routes();
      await open(`/live-map?site=${SITE_NORTH}`);
      const away = page.getByRole("region", { name: "Not on this map" });
      await expect.element(away.getByText("On Map 1, replaced")).toBeVisible();
      await expect
        .element(away.getByText("No position recorded at this site").first())
        .toBeVisible();
      const on = page.getByRole("region", { name: "Robots on this map" });
      await expect.element(on.getByRole("button", { name: "Q-05" })).toBeVisible();
      await expectNoAxeViolations();
    });

    it("hides a robot's marker when it is unchecked", async () => {
      routes();
      await open(`/live-map?site=${SITE_NORTH}`);
      await vi.waitFor(() => expect(deckLayer("bodies")?.props.data).toHaveLength(1));
      await userEvent.click(page.getByRole("checkbox", { name: "Show Q-05 on map" }));
      await vi.waitFor(() => expect(deckLayer("bodies")?.props.data).toHaveLength(0));
    });

    it("shows the re-map notice within 24 h of the re-map, and not after", async () => {
      routes({ remappedHoursAgo: 2 });
      await open(`/live-map?site=${SITE_NORTH}`);
      await expect.element(page.getByText(/^Site re-mapped at \d\d:\d\d$/)).toBeVisible();
      await expect
        .element(
          page.getByText("Robots that don't report their map are assumed to be on the new map."),
        )
        .toBeVisible();
      unmountApp();
      vi.restoreAllMocks();
      routes({ remappedHoursAgo: 25 });
      await open(`/live-map?site=${SITE_NORTH}`);
      await expect.element(page.getByRole("button", { name: "Q-05" })).toBeVisible();
      expect(page.getByText(/Site re-mapped/).elements()).toHaveLength(0);
    });

    it("says live positions are not available on an older server, and draws no robots", async () => {
      const api = routes();
      await open(`/live-map?site=${SITE_NORTH}`, []);
      await expect
        .element(page.getByText("Live positions are not available on this server"))
        .toBeVisible();
      await vi.waitFor(() => expect(deckLayer("bodies")?.props.data).toHaveLength(0));
      expect(api.calls.some((c) => c.path.endsWith("/live-map/positions"))).toBe(false);
      await expectNoAxeViolations();
    });

    it("says No map yet for a site without a map", async () => {
      routes({ noMap: true });
      await open(`/live-map?site=${SITE_NORTH}`, ["positions"], "site-manager");
      await expect.element(page.getByText("No map yet")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Open Maps" })).toBeVisible();
      await expectNoAxeViolations();
    });

    it("opens the person's first site by name without ?site=", async () => {
      routes();
      const { router } = await open("/live-map", ["positions"], "viewer");
      await expect
        .poll(() => router.state.location.search as Record<string, unknown>)
        .toEqual({ site: SITE_HQ });
      await expect.element(page.getByText("No map yet")).toBeVisible();
    });
  });
}
