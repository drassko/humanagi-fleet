// Synthetic test data: not real tenants, sites or robots (CLAUDE.md §5.2).
/**
 * Screen 02 in both themes (F-10, plan item 18), before the command bar: the
 * site from the fleet row, then the state read; no run and a run with
 * progress; the error panel only while an error is latched; the empty states
 * of later items (and F-11's sensor kit panel without a kit); the hidden tabs;
 * and a robot that is not found.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { stubApi } from "../../test/fake-api";
import { fakeLive } from "../../test/fake-live";
import { renderApp, unmountApp } from "../../test/render-app";
import { FLEET_RESPONSE, FLEET_ROBOTS, SERVER_TIME } from "../fleet/fixtures/synthetic/fleet";
import { decks, deckLayer } from "../../test/fake-deck";
import { GRAPH, mapList, positions, VERSION } from "../live-map/fixtures/synthetic/live-map";
import { ALL_UPLOADED, NO_CAPTURES } from "./fixtures/synthetic/captures";

vi.mock("@deck.gl/core", () => import("../../test/fake-deck").then((m) => m.core));
vi.mock("@deck.gl/layers", () => import("../../test/fake-deck").then((m) => m.layers));

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

const byName = (name: string) => {
  const r = FLEET_ROBOTS.find((x) => x.name === name);
  if (r === undefined) throw new Error(name);
  return r;
};

/** The state read for a fleet row, as the API answers it. */
function stateOf(r: (typeof FLEET_ROBOTS)[number], extra: Record<string, unknown> = {}) {
  const FLEET_ONLY = new Set(["id", "name", "siteId", "role", "model", "latestStop"]);
  const rest = Object.fromEntries(Object.entries(r).filter(([k]) => !FLEET_ONLY.has(k)));
  return {
    ...rest,
    serverTime: SERVER_TIME,
    online: true,
    missionResult: null,
    errorMessage: null,
    pose: null,
    latestCommands: { stopRequest: null, endMission: null, reset: null },
    ...extra,
  };
}

function routes(
  name: string,
  extra: Record<string, unknown> = {},
  maps: Parameters<typeof stubApi>[0] = {},
  runs: Parameters<typeof stubApi>[0] = {},
) {
  const r = byName(name);
  return stubApi({
    // F-14a: the map panel; no map unless a test gives one.
    [`GET /v1/sites/${r.siteId}/maps`]: () => ({
      body: { currentMapId: null, periods: [], maps: [] },
    }),
    "GET /v1/sites": () => ({ body: { items: [], nextCursor: null } }),
    ...maps,
    "GET /v1/fleet": (_b, url) => {
      const robotId = url.searchParams.get("robotId");
      const robots = FLEET_ROBOTS.filter((x) => robotId === null || x.id === robotId);
      return robots.length === 0 && robotId !== null
        ? {
            status: 404,
            body: { type: "urn:humanagi:problem:not-found", title: "Not found", status: 404 },
          }
        : { body: { ...FLEET_RESPONSE, robots } };
    },
    [`GET /v1/sites/${r.siteId}/robots/${r.id}/state`]: () => ({ body: stateOf(r, extra) }),
    [`GET /v1/sites/${r.siteId}/robots/${r.id}/sensor-kit`]: () => ({ body: null }),
    // F-12: no captures yet, nothing left to upload.
    [`GET /v1/sites/${r.siteId}/robots/${r.id}/captures`]: () => ({ body: NO_CAPTURES }),
    [`GET /v1/sites/${r.siteId}/robots/${r.id}/uploads`]: () => ({ body: ALL_UPLOADED }),
    // F-18b: the POI panel; no dispatched run unless a test gives one.
    [`GET /v1/sites/${r.siteId}/runs`]: () => ({ body: { items: [], nextCursor: null } }),
    ...runs,
  });
}

afterEach(() => {
  unmountApp();
  decks.length = 0;
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the robot dashboard (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("reads the site from the fleet row, then shows a robot with no run", async () => {
      const api = routes("Q-01");
      const r = byName("Q-01");
      renderApp({ path: `/fleet/${r.id}`, me: persona("viewer"), features: productionFeatures });
      await expect.element(page.getByRole("heading", { name: "Q-01" })).toBeVisible();
      await expect.element(page.getByText("No mission running")).toBeVisible();
      expect(api.calls.map((c) => c.path)).toContain(`/v1/sites/${r.siteId}/robots/${r.id}/state`);
      expect(page.getByRole("heading", { name: "Error" }).elements()).toHaveLength(0);
    });

    it("shows a run with its waypoint progress", async () => {
      routes("Q-03");
      renderApp({
        path: `/fleet/${byName("Q-03").id}`,
        me: persona("viewer"),
        features: productionFeatures,
      });
      await expect.element(page.getByText("example-mission.json", { exact: false })).toBeVisible();
      await expect
        .element(page.getByRole("progressbar", { name: "Waypoint 4 of 9" }))
        .toHaveAttribute("aria-valuenow", "4");
    });

    it("shows the error panel while an error is latched: the reason first, the robot's message after", async () => {
      routes("Q-07", { errorMessage: "Lidar lost track (synthetic)" });
      renderApp({
        path: `/fleet/${byName("Q-07").id}`,
        me: persona("viewer"),
        features: productionFeatures,
      });
      await expect.element(page.getByRole("heading", { name: "Error" })).toBeVisible();
      await expect.element(page.getByText(/^Position lost · \d\d:\d\d$/)).toBeVisible();
      await expect
        .element(page.getByText("Lidar lost track (synthetic)", { exact: false }))
        .toBeVisible();
      await expect.element(page.getByText("· reported by the robot")).toBeVisible();
    });

    it("shows the latest dispatched run's points of interest, with a link to the run (F-18b)", async () => {
      const r = byName("Q-01");
      const runId = "7e000000-0000-4000-8000-000000000001";
      routes(
        "Q-01",
        {},
        {},
        {
          [`GET /v1/sites/${r.siteId}/runs`]: () => ({
            body: {
              items: [
                {
                  id: runId,
                  robotId: r.id,
                  routeId: "r",
                  routeName: "North round",
                  routeVersion: 3,
                },
              ],
              nextCursor: null,
            },
          }),
          [`GET /v1/sites/${r.siteId}/runs/${runId}/progress`]: () => ({
            body: {
              runId,
              computedAt: SERVER_TIME,
              counted: 1,
              total: 2,
              rows: [
                {
                  stop: 1,
                  poiId: "p1",
                  poiName: "Pump P-101",
                  nodeId: 7,
                  state: "uploaded",
                  reason: { code: "awaiting_analysis", params: {} },
                  extra: [],
                  captures: { listed: 0, verified: 1, lost: 0 },
                  lost: [],
                  skips: [],
                },
                {
                  stop: 2,
                  poiId: "p2",
                  poiName: null,
                  nodeId: 12,
                  state: "pending",
                  reason: null,
                  extra: [],
                  captures: { listed: 0, verified: 0, lost: 0 },
                  lost: [],
                  skips: [],
                },
              ],
              unmatched: [],
              waitingSince: null,
            },
          }),
        },
      );
      renderApp({ path: `/fleet/${r.id}`, me: persona("viewer"), features: productionFeatures });
      await expect.element(page.getByText("Pump P-101")).toBeVisible();
      await expect.element(page.getByText("Waiting for analysis")).toBeVisible();
      await expect.element(page.getByText("Unknown POI (node 12)")).toBeVisible();
      await expect.element(page.getByRole("link", { name: "North round · r3" })).toBeVisible();
    });

    it("shows the empty states of later items and only the Overview tab", async () => {
      routes("Q-01");
      renderApp({
        path: `/fleet/${byName("Q-01").id}`,
        me: persona("viewer"),
        features: productionFeatures,
      });
      await expect.element(page.getByRole("heading", { name: "Q-01" })).toBeVisible();
      for (const text of [
        "The live map arrives with the site's map.",
        "No dispatched run yet.",
        "Sensor kit: none attached",
      ]) {
        await expect.element(page.getByText(text)).toBeVisible();
      }
      // This panel and the POIs panel, while the robot has no captures (F-12).
      await expect.element(page.getByText("All uploaded")).toBeVisible();
      expect(page.getByText("No captures yet.").elements()).toHaveLength(2);
      expect(
        page
          .getByRole("tab")
          .elements()
          .map((e) => e.textContent),
      ).toEqual(["Overview"]);
    });

    it("says when live updates are paused", async () => {
      routes("Q-01");
      const live = fakeLive();
      renderApp({
        path: `/fleet/${byName("Q-01").id}`,
        me: persona("viewer"),
        features: productionFeatures,
        live,
      });
      await expect.element(page.getByRole("heading", { name: "Q-01" })).toBeVisible();
      live.last().status("paused");
      await expect.element(page.getByText("Live updates paused")).toBeVisible();
      live.last().status("live");
      await expect.element(page.getByText("Live updates paused")).not.toBeInTheDocument();
    });

    it("says when a robot is not found", async () => {
      routes("Q-01");
      renderApp({
        path: "/fleet/0b000000-0000-4000-8000-0000000000ff",
        me: persona("viewer"),
        features: productionFeatures,
      });
      await expect.element(page.getByRole("heading", { name: "Robot not found" })).toBeVisible();
      await expect.element(page.getByRole("link", { name: "Back to the fleet" })).toBeVisible();
    });
  });
}

// One theme: the test waits out a real 20 s interval.
describe("the robot dashboard's 20 s re-read", () => {
  it("reads the robot's row again after 20 s, so a quiet robot's lease stays fresh (Technical Plan §4)", async () => {
    const api = routes("Q-01");
    renderApp({
      path: `/fleet/${byName("Q-01").id}`,
      me: persona("viewer"),
      features: productionFeatures,
    });
    await expect.element(page.getByRole("heading", { name: "Q-01" })).toBeVisible();
    const reads = () => api.calls.filter((c) => c.path === "/v1/fleet").length;
    const first = reads();
    await new Promise((r) => setTimeout(r, 21_000));
    expect(reads()).toBeGreaterThan(first);
  }, 40_000);
});

// F-14a plan item 43: the map panel's four states. The live map fixture's
// positions put Q-05 on the Map and Q-01 on the replaced Map.
describe("the robot page's map panel (F-14a)", () => {
  const mapRoutes = (siteId: string) => ({
    [`GET /v1/sites/${siteId}/maps`]: () => ({ body: mapList(48) }),
    [`GET /v1/sites/${siteId}/map-versions/2`]: () => ({ body: VERSION }),
    [`GET /v1/sites/${siteId}/map-versions/2/graph`]: () => ({ body: GRAPH }),
    [`GET /v1/sites/${siteId}/live-map/positions`]: () => ({ body: positions() }),
  });

  async function open(name: string, features: string[]) {
    const live = fakeLive();
    renderApp({
      path: `/fleet/${byName(name).id}`,
      me: persona("viewer"),
      features: productionFeatures,
      live,
    });
    await expect.poll(() => live.clients.length).toBeGreaterThan(0);
    live.last().ready(features);
    await expect.element(page.getByRole("heading", { name })).toBeVisible();
    return live;
  }

  it("draws the robot with its path, its position, and a link to the live map", async () => {
    const r = byName("Q-05");
    routes("Q-05", {}, mapRoutes(r.siteId));
    const live = await open("Q-05", ["positions"]);
    await vi.waitFor(() => expect(deckLayer("bodies")?.props.data).toHaveLength(1));
    expect(deckLayer("paths")?.props.data).toHaveLength(1);
    await expect.element(page.getByText(/^x 3\.25 m · y -1\.50 m · /)).toBeVisible();
    // F-15a: no handover read here, so no version given yet.
    await expect.element(page.getByText("none yet")).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "Open in live map" }))
      .toHaveAttribute("href", `/live-map?site=${r.siteId}&robot=${r.id}`);
    // F-14b: the robot's history, in the live map's History mode.
    await expect
      .element(page.getByRole("link", { name: "Open history" }))
      .toHaveAttribute("href", `/live-map?site=${r.siteId}&mode=history&robots=${r.id}&v=1`);
    // The panel asks for this robot's positions only.
    expect([...live.last().positionRequests].map((p) => p.robots)).toEqual([[r.id]]);
  });

  it("says why a robot is not on the map", async () => {
    routes("Q-01", {}, mapRoutes(byName("Q-01").siteId));
    await open("Q-01", ["positions"]);
    await expect.element(page.getByText("Q-01: On Map 1, replaced")).toBeVisible();
    await vi.waitFor(() => expect(deckLayer("bodies")?.props.data).toHaveLength(0));
  });

  it("says the site has no map yet", async () => {
    routes("Q-05");
    await open("Q-05", ["positions"]);
    await expect.element(page.getByText("The live map arrives with the site's map.")).toBeVisible();
  });

  it("says live positions are not available on an older server", async () => {
    routes("Q-05", {}, mapRoutes(byName("Q-05").siteId));
    await open("Q-05", []);
    await expect
      .element(page.getByText("Live positions are not available on this server"))
      .toBeVisible();
  });
});
