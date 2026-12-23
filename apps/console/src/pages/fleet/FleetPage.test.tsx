// Synthetic test data: not real tenants, sites or robots (CLAUDE.md §5.2).
/**
 * Screen 01 in both themes (F-10, plan item 17): the counts and order of
 * CUJ 1, the tabs, the site selector, the bound, grid and list parity, the
 * empty states of later items, the hidden actions, live updates paused, a
 * robot never connected, and a robot refreshed alone by its live event.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { stubApi } from "../../test/fake-api";
import { fakeLive } from "../../test/fake-live";
import { renderApp, unmountApp } from "../../test/render-app";
import { FLEET_RESPONSE, FLEET_ROBOTS, SITE_HQ, SITE_NORTH } from "./fixtures/synthetic/fleet";

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

function routes(over: Partial<typeof FLEET_RESPONSE> = {}) {
  return stubApi({
    "GET /v1/fleet": (_body, url) => {
      const robotId = url.searchParams.get("robotId");
      const siteId = url.searchParams.get("siteId");
      const robots = FLEET_ROBOTS.filter(
        (r) => (robotId === null || r.id === robotId) && (siteId === null || r.siteId === siteId),
      );
      return { body: { ...FLEET_RESPONSE, robots, ...over } };
    },
  });
}

/** The robot names on the cards, in grid order. */
const cardNames = () =>
  page
    .getByRole("region", { name: "Robots" })
    .getByRole("link")
    .elements()
    .map((e) => /[QH]-\d\d/.exec(e.textContent ?? "")?.[0]);

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the fleet overview (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("counts the robots working and who needs attention, and orders the grid by it (CUJ 1)", async () => {
      routes();
      renderApp({ path: "/fleet", me: persona("operator"), features: productionFeatures });
      await expect.element(page.getByRole("heading", { name: "Fleet" })).toBeVisible();
      await expect.element(page.getByText("1 charging · 2 offline")).toBeVisible();
      await expect.element(page.getByText("/ 11")).toBeVisible();
      await expect.element(page.getByRole("tab", { name: /Needs attention\s*4/ })).toBeVisible();
      await expect
        .element(page.getByText("11 robots · HQ (synthetic) and Plant North (synthetic) · live"))
        .toBeVisible();
      // Error and the stop prompt first, then Offline, then everyone else by name.
      expect(cardNames()).toEqual([
        "Q-07",
        "Q-11",
        "Q-08",
        "Q-10",
        "H-04",
        "H-09",
        "Q-01",
        "Q-02",
        "Q-03",
        "Q-05",
        "Q-06",
      ]);
      await expect.element(page.getByText("Never connected")).toBeVisible();
      await expect.element(page.getByText("Stop not confirmed · send a new stop")).toBeVisible();
    });

    it("splits the tabs by attention and role", async () => {
      routes();
      renderApp({ path: "/fleet", me: persona("operator"), features: productionFeatures });
      await expect.element(page.getByText("Q-01")).toBeVisible();
      await page.getByRole("tab", { name: /Needs attention/ }).click();
      await expect.poll(cardNames).toEqual(["Q-07", "Q-11", "Q-08", "Q-10"]);
      await page.getByRole("tab", { name: /Meet & Greet/ }).click();
      await expect.poll(cardNames).toEqual(["H-04", "H-09"]);
      await page.getByRole("tab", { name: /Inspection/ }).click();
      await expect.poll(() => cardNames().length).toBe(9);
    });

    it("narrows to one site, and watches every site it shows", async () => {
      const api = routes();
      const live = fakeLive();
      renderApp({ path: "/fleet", me: persona("operator"), features: productionFeatures, live });
      await expect.element(page.getByText("Q-01")).toBeVisible();
      await expect
        .poll(() => [...live.last().watched.keys()].sort())
        .toEqual([SITE_HQ, SITE_NORTH].sort());
      await page.getByRole("combobox", { name: "Site" }).click();
      await page.getByRole("option", { name: "HQ (synthetic)" }).click();
      await expect.poll(() => cardNames().sort()).toEqual(["H-09", "Q-08"]);
      expect(api.calls.some((c) => c.path === "/v1/fleet")).toBe(true);
      await expect.poll(() => [...live.last().watched.keys()]).toEqual([SITE_HQ]);
    });

    it("says when it shows only the first 1,000 robots", async () => {
      routes({ truncated: true });
      renderApp({ path: "/fleet", me: persona("operator"), features: productionFeatures });
      await expect.element(page.getByText("Showing the first 1,000 robots")).toBeVisible();
    });

    it("lists the same robots as the grid", async () => {
      routes();
      renderApp({ path: "/fleet", me: persona("operator"), features: productionFeatures });
      await expect.element(page.getByText("Q-01")).toBeVisible();
      await page.getByRole("button", { name: "List view" }).click();
      const table = page.getByRole("table");
      await expect.element(table).toBeVisible();
      // A header row plus one row per robot.
      expect(table.getByRole("row").elements()).toHaveLength(FLEET_ROBOTS.length + 1);
      await expect.element(table.getByRole("link", { name: "Q-07" })).toBeVisible();
    });

    it("shows the empty states of the items that own them, and no link to a page that does not exist", async () => {
      routes();
      renderApp({ path: "/fleet", me: persona("operator"), features: productionFeatures });
      await expect.element(page.getByText("Q-01")).toBeVisible();
      for (const text of [
        "No alarm data yet. Alarms appear once inspections are analysed.",
        "No missions yet. Scheduled and dispatched missions appear here.",
        "No inspections yet.",
      ]) {
        expect(page.getByText(text).elements().length, text).toBeGreaterThan(0);
      }
      expect(page.getByRole("button", { name: "New mission" }).elements()).toHaveLength(0);
    });

    it("links to the live map of the site shown, or to the live map with all sites (F-14a)", async () => {
      routes();
      renderApp({ path: "/fleet", me: persona("operator"), features: productionFeatures });
      const link = page.getByRole("main").getByRole("link", { name: "Live map" });
      await expect.element(link).toHaveAttribute("href", "/live-map");
      await page.getByRole("combobox", { name: "Site" }).click();
      await page.getByRole("option", { name: "Plant North (synthetic)" }).click();
      await expect.element(link).toHaveAttribute("href", `/live-map?site=${SITE_NORTH}`);
    });

    it("says when live updates are paused", async () => {
      routes();
      const live = fakeLive();
      renderApp({ path: "/fleet", me: persona("operator"), features: productionFeatures, live });
      await expect.element(page.getByText("Q-01")).toBeVisible();
      live.last().status("paused");
      await expect.element(page.getByText("Live updates paused")).toBeVisible();
      live.last().status("live");
      await expect.element(page.getByText("Live updates paused")).not.toBeInTheDocument();
    });

    it("refreshes one robot on its live event, after the debounce, without re-reading the fleet", async () => {
      const api = routes();
      const live = fakeLive();
      renderApp({ path: "/fleet", me: persona("operator"), features: productionFeatures, live });
      await expect.element(page.getByText("Q-01")).toBeVisible();
      const robot = FLEET_ROBOTS[0];
      if (robot === undefined) throw new Error("fixture");
      const fleetReads = () => api.calls.filter((c) => c.path === "/v1/fleet").length;
      const before = fleetReads();
      live.last().event({ type: "robot.state", siteId: robot.siteId, robotId: robot.id });
      live.last().event({ type: "robot.state", siteId: robot.siteId, robotId: robot.id });
      // Both events within 250 ms: one single-robot read.
      await expect.poll(fleetReads).toBe(before + 1);
      await new Promise((r) => setTimeout(r, 400));
      expect(fleetReads()).toBe(before + 1);
    });
  });
}

// One theme: the test waits out a real 20 s interval.
describe("the fleet overview's 20 s re-read", () => {
  it("reads the whole fleet again after 20 s, so every lease stays fresh (Technical Plan §4)", async () => {
    const api = routes();
    renderApp({ path: "/fleet", me: persona("operator"), features: productionFeatures });
    await expect.element(page.getByText("Q-01")).toBeVisible();
    const fleetReads = () => api.calls.filter((c) => c.path === "/v1/fleet").length;
    const first = fleetReads();
    await new Promise((r) => setTimeout(r, 21_000));
    expect(fleetReads()).toBeGreaterThan(first);
  }, 40_000);
});
