// Synthetic test data: not real tenants, sites, maps or robots (CLAUDE.md §5.2).
/**
 * History mode of the live map (F-14b plan item 13) in both themes with axe,
 * deck.gl replaced by a fake: an address naming Q-05 draws its stop, timeline
 * and events; "Go to" moves the moment into the address; the switch opens the
 * default period with Apply waiting for a robot and no live positions asked
 * for; an invalid address and robots not shown get their notices; an older
 * api gets its sentence.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { productionFeatures } from "../../../features";
import { expectNoAxeViolations } from "../../../test/axe";
import { decks, deckLayer } from "../../../test/fake-deck";
import { stubApi } from "../../../test/fake-api";
import { fakeLive } from "../../../test/fake-live";
import { renderApp, unmountApp } from "../../../test/render-app";
import { FLEET_RESPONSE } from "../../fleet/fixtures/synthetic/fleet";
import { historyMain, historyPeriod, historyResponse } from "../fixtures/synthetic/history";
import {
  GRAPH,
  MAP_NOW,
  mapList,
  NORTH_ROBOTS,
  Q01,
  Q05,
  SITE_HQ,
  SITE_NORTH,
  SITES,
  VERSION,
} from "../fixtures/synthetic/live-map";

vi.mock("@deck.gl/core", () => import("../../../test/fake-deck").then((m) => m.core));
vi.mock("@deck.gl/layers", () => import("../../../test/fake-deck").then((m) => m.layers));

const operator = () => {
  const p = personaById("operator");
  if (p === undefined) throw new Error("operator");
  return p.me;
};

const NAMED_GRAPH = {
  ...GRAPH,
  nodes: GRAPH.nodes.map((n) => (n.id === 1 ? { ...n, name: "Pump hall" } : n)),
};

function routes(opts: { olderApi?: boolean } = {}) {
  const north = `/v1/sites/${SITE_NORTH}`;
  return stubApi({
    "GET /v1/sites": () => ({ body: SITES }),
    "GET /v1/fleet": (_b, url) => ({
      body: {
        ...FLEET_RESPONSE,
        robots: url.searchParams.get("siteId") === SITE_NORTH ? NORTH_ROBOTS : [],
      },
    }),
    [`GET ${north}/maps`]: () => ({ body: mapList(48) }),
    [`GET /v1/sites/${SITE_HQ}/maps`]: () => ({
      body: { currentMapId: null, periods: [], maps: [] },
    }),
    [`GET ${north}/map-versions/2`]: () => ({ body: VERSION }),
    [`GET ${north}/map-versions/2/graph`]: () => ({ body: NAMED_GRAPH }),
    ...(opts.olderApi === true
      ? {}
      : {
          [`GET ${north}/history`]: () => ({ body: historyMain() }),
          [`GET ${north}/history/events`]: () => ({ body: historyResponse() }),
          [`GET ${north}/history/at`]: (_b: unknown, url: URL) => ({
            body: {
              t: url.searchParams.get("t"),
              robots: [
                {
                  robotId: Q05,
                  at: url.searchParams.get("t"),
                  ageSeconds: 4,
                  frame: "map",
                  x: 4,
                  y: -1,
                  h: 0,
                  mapId: MAP_NOW,
                  basis: "assumed",
                  reason: null,
                },
              ],
            },
          }),
        }),
  });
}

async function open(path: string) {
  const live = fakeLive();
  const app = renderApp({ path, me: operator(), features: productionFeatures, live });
  await expect.poll(() => live.clients.length).toBeGreaterThan(0);
  live.last().ready(["positions"]);
  return { ...app, live };
}

const addressOf = (robots: string) => {
  const { from, to } = historyPeriod();
  const iso = (ms: number) => new Date(ms).toISOString();
  return `/live-map?site=${SITE_NORTH}&mode=history&from=${iso(from)}&to=${iso(to)}&at=${iso(from + 200_000)}&robots=${robots}&v=1`;
};

afterEach(() => {
  unmountApp();
  decks.length = 0;
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`history mode (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("draws the period of an address: stop, timeline, events and named nodes", async () => {
      routes();
      await open(addressOf(Q05));
      await expect
        .element(
          page
            .getByRole("img", { name: "Q-05 timeline" })
            .or(page.getByLabelText("Q-05 timeline"))
            .first(),
        )
        .toBeVisible();
      await vi.waitFor(() => expect(deckLayer("stops")?.props.data).toHaveLength(1));
      await vi.waitFor(() => expect(deckLayer("nodes")?.props.data).toHaveLength(1));
      const events = page.getByRole("region", { name: "Events" });
      await expect.element(events.getByText("Capture done")).toBeVisible();
      await expect.element(events.getByText("node 1 (node reported)")).toBeVisible();
      await expect.element(events.getByText("Command: pause")).toBeVisible();
      await expect
        .element(page.getByRole("region", { name: "Named nodes" }).getByText("Pump hall"))
        .toBeVisible();
      await expect
        .element(page.getByText("On this map (assumed: the robot does not report its map)"))
        .toBeVisible();
      await expectNoAxeViolations();
    });

    it("moves the moment to an event with Go to, and keeps it in the address", async () => {
      const api = routes();
      const { router } = await open(addressOf(Q05));
      const events = page.getByRole("region", { name: "Events" });
      await expect.element(events.getByText("Capture done")).toBeVisible();
      await userEvent.click(events.getByRole("button", { name: "Go to" }).first());
      const { from } = historyPeriod();
      await expect
        .poll(() => (router.state.location.search as Record<string, unknown>)["at"])
        .toBe(new Date(from).toISOString());
      expect((router.state.location.search as Record<string, unknown>)["event"]).toBeTypeOf(
        "string",
      );
      await expect.poll(() => api.calls.some((c) => c.path.endsWith("/history/at"))).toBe(true);
      // The moment read moves the marker to its sample, and the popover gives its age (CUJ 2).
      await userEvent.click(page.getByRole("button", { name: "Q-05", exact: true }));
      const popover = page.getByRole("dialog", { name: "Q-05 on the map" });
      await expect.element(popover).toBeVisible();
      await expect.element(popover.getByText("x 4.00 m · y -1.00 m")).toBeVisible();
      await expect.element(popover.getByText("position 4 s before")).toBeVisible();
      await expect.element(popover.getByText("At the moment")).toBeVisible();
      await expectNoAxeViolations();
    });

    it("opens the default period from the switch, waits for a robot, and asks for no live positions", async () => {
      const api = routes();
      const { router, live } = await open(`/live-map?site=${SITE_NORTH}`);
      await userEvent.click(page.getByRole("tab", { name: "History" }));
      await expect
        .poll(() => router.state.location.search as Record<string, unknown>)
        .toEqual({ site: SITE_NORTH, mode: "history" });
      await expect
        .element(page.getByRole("button", { name: "Apply" }))
        .toHaveAttribute("aria-disabled", "true");
      expect(page.getByText("Address not usable as given").elements()).toHaveLength(0);
      expect(api.calls.some((c) => c.path.endsWith("/history"))).toBe(false);
      await userEvent.click(page.getByRole("checkbox", { name: "Show Q-05 in history" }));
      await userEvent.click(page.getByRole("button", { name: "Apply" }));
      await expect.poll(() => api.calls.some((c) => c.path.endsWith("/history"))).toBe(true);
      await expect
        .poll(() => (router.state.location.search as Record<string, unknown>)["robots"])
        .toBe(Q05);
      expect(live.last().positionRequests.size).toBe(0);
      await expectNoAxeViolations();
    });

    it("says when the address was not usable, and when robots in it are not shown", async () => {
      routes();
      await open(`/live-map?site=${SITE_NORTH}&mode=history&from=yesterday&robots=${Q05}`);
      await expect.element(page.getByText("Address not usable as given")).toBeVisible();
      unmountApp();
      vi.restoreAllMocks();
      routes();
      await open(addressOf(`${Q05},${Q01}`));
      await expect.element(page.getByText("1 robot in the address is not shown")).toBeVisible();
      await expectNoAxeViolations();
    });

    it("says history needs a newer platform version on an older api", async () => {
      routes({ olderApi: true });
      await open(addressOf(Q05));
      await expect.element(page.getByText("History needs a newer platform version")).toBeVisible();
      await expectNoAxeViolations();
    });
  });
}
