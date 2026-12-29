// Synthetic test data: not real tenants, sites, routes or maps (CLAUDE.md §5.2).
/**
 * The route planner (F-17a plan item 19): the canvas inputs (POIs pickable, every other layer
 * locked, the route drawn as extra layers), a POI pick adds a stop, the stop list reorders by
 * keyboard, operators get no draft and no route calls, a draft someone else holds is read-only,
 * and a publish refused for changed legs says so; both themes; axe.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { expectNoAxeViolations } from "../../test/axe";
import { problem, stubApi } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import type { EditorCanvasProps } from "../maps/editor/EditorCanvas";
import {
  draft,
  GRAPH,
  leg,
  MAPS,
  POI_A,
  POI_B,
  POIS,
  ROUTE,
  SITE_A,
  SITES,
} from "./fixtures/synthetic/routes";

const canvas = vi.hoisted(() => ({ props: null as EditorCanvasProps | null }));
vi.mock("../maps/editor/EditorCanvas", () => ({
  EditorCanvas: (props: EditorCanvasProps) => {
    canvas.props = props;
    return <div role="img" aria-label={props.label} />;
  },
}));

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

const DOC = {
  robotModel: "GO2-W",
  startNode: 0,
  endNode: 0,
  stops: [{ poiId: POI_A }, { poiId: POI_B }],
  plan: null,
  legs: { versionNumber: 2, items: [leg([0, 1]), leg([1, 2]), leg([2, 1, 0])] },
};

function routes(holder: string | null, extra: Parameters<typeof stubApi>[0] = {}) {
  return stubApi({
    "GET /v1/sites": () => ({ body: SITES }),
    "GET /v1/robot-models": () => ({ body: [{ id: "m1", code: "GO2-W", name: "Go2-W" }] }),
    [`GET /v1/sites/${SITE_A}/maps`]: () => ({ body: MAPS }),
    [`GET /v1/sites/${SITE_A}/map-versions/2`]: () => ({ body: { number: 2, grid: null } }),
    [`GET /v1/sites/${SITE_A}/map-versions/2/graph`]: () => ({ body: GRAPH }),
    [`GET /v1/sites/${SITE_A}/map-versions/2/zones`]: () => ({ body: { items: [] } }),
    [`GET /v1/sites/${SITE_A}/map-versions/2/notes`]: () => ({ body: { items: [] } }),
    [`GET /v1/sites/${SITE_A}/map-versions/2/pois`]: () => ({ body: POIS }),
    [`GET /v1/sites/${SITE_A}/map-versions/2/route-leg`]: (_b, url) => {
      const from = Number(url.searchParams.get("from"));
      const to = Number(url.searchParams.get("to"));
      const nodes = from <= to ? range(from, to) : range(to, from).reverse();
      return { body: { ...leg(nodes), anchorCount: 1, warnings: [], caveats: [] } };
    },
    [`GET /v1/sites/${SITE_A}/routes/${ROUTE}/route`]: () => ({ status: 404 }),
    [`GET /v1/sites/${SITE_A}/routes/${ROUTE}`]: () => ({
      body: { id: ROUTE, siteId: SITE_A, name: "Morning round", latestVersion: null, versions: [] },
    }),
    [`POST /v1/sites/${SITE_A}/routes/${ROUTE}/draft`]: () => ({ body: draft(holder, DOC) }),
    [`PUT /v1/sites/${SITE_A}/routes/${ROUTE}/draft`]: () => ({ body: { revision: 2 } }),
    [`POST /v1/sites/${SITE_A}/routes/${ROUTE}/draft/lease`]: () => ({
      body: { leaseExpiresAt: "2099-01-01T00:00:00.000Z" },
    }),
    ...extra,
  });
}

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

afterEach(() => {
  unmountApp();
  canvas.props = null;
});

for (const theme of ["dark", "light"] as const) {
  describe(`the route planner (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("gives the canvas pickable POIs and locked map layers, and draws the route", async () => {
      const api = routes(persona("tenant-admin").person.id);
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      await expect
        .element(page.getByRole("img", { name: /Route planner map: 2 stops/ }))
        .toBeInTheDocument();
      const props = canvas.props as EditorCanvasProps;
      expect(props.readOnly).toBe(true);
      expect(props.locked.has("pois")).toBe(false);
      expect(props.locked.has("graph")).toBe(true);
      expect((props.extraLayers ?? []).map((l) => l.id)).toEqual([
        "route-path",
        "route-arrows",
        "route-stops",
        "route-stop-numbers",
      ]);
      await expect.element(page.getByRole("button", { name: "Publish r1" })).toBeVisible();
      await expect.element(page.getByText("Not estimated").first()).toBeVisible();
      await expectNoAxeViolations();
      expect(api.calls.some((c) => c.method === "POST" && c.path.endsWith("/draft"))).toBe(true);
    });

    it("reorders by keyboard and looks up only the legs whose ends changed", async () => {
      const api = routes(persona("tenant-admin").person.id);
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      const down = page.getByRole("button", { name: "Move Pump P-1 down" });
      await expect.element(down).toBeVisible();
      const before = api.calls.filter((c) => c.path.endsWith("/route-leg")).length;
      await down.click();
      await expect.element(page.getByRole("button", { name: "Move Pump P-1 up" })).toBeVisible();
      await expect
        .poll(() => api.calls.filter((c) => c.path.endsWith("/route-leg")).length - before)
        .toBe(3);
    });

    it("gives operators a plan with no draft, no route calls and no publish", async () => {
      const api = routes(null);
      renderApp({
        path: `/routes/${SITE_A}/new`,
        me: persona("operator"),
        features: productionFeatures,
      });
      await expect
        .element(page.getByText("Plans are not kept. Ask a site manager to save a route."))
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: /Publish/ })).not.toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: "Validate" })).not.toBeInTheDocument();
      expect(api.calls.some((c) => c.path.includes("/routes"))).toBe(false);
      // A POI pick on the map adds a stop.
      await expect.element(page.getByRole("img", { name: /0 stops/ })).toBeInTheDocument();
      canvas.props?.onClick({ x: 2, y: 0, pick: { layer: "poi", poiId: POI_A } });
      await expect.element(page.getByRole("img", { name: /1 stops/ })).toBeInTheDocument();
    });

    it("shows a draft someone else holds read-only, with Take over", async () => {
      routes("0e000000-0000-4000-8000-0000000000ff");
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      await expect.element(page.getByText("Being edited by Ana Manager.")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Take over" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Move Pump P-1 down" }))
        .not.toBeInTheDocument();
    });

    it("says when a publish is refused because the legs changed", async () => {
      routes(persona("tenant-admin").person.id, {
        [`POST /v1/sites/${SITE_A}/routes/${ROUTE}/draft/publish`]: () =>
          problem("legs-mismatch", 409),
      });
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      await page.getByRole("button", { name: "Publish r1" }).click();
      await expect
        .element(
          page.getByText("The map changed since these legs were computed. Refresh and check them."),
        )
        .toBeVisible();
    });
  });
}
