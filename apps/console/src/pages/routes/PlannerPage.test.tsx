// Synthetic test data: not real tenants, sites, routes or maps (CLAUDE.md §5.2).
/**
 * The route planner (F-17a plan item 19): the canvas inputs (POIs pickable, every other layer
 * locked, the route drawn as extra layers), a POI pick adds a stop, the stop list reorders by
 * keyboard, operators get no draft and no route calls, a draft someone else holds is read-only,
 * and a publish refused for changed legs says so; people who may not edit see the published route
 * with its validity; a map publish refreshes every leg, retrying while tables are pending, and
 * marks the legs whose nodes or anchors changed; the stops a plan drops are listed; both themes;
 * axe. F-17b (plan item 23): via-points from the list and the map, locks and the lock rule's
 * notice with undo, the planning button's label, Re-plan unlocked with the echoed intent, a chain
 * not planned kept in the draft, a 429 retried, undo with no lookup, a late lookup not overwriting
 * an undo, compare on the same Map and after a re-map, and an operator's leave warning.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { productionFeatures } from "../../features";
import { expectNoAxeViolations } from "../../test/axe";
import { problem, stubApi } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import type { EditorCanvasProps } from "../maps/editor/EditorCanvas";
import { RETRY_MS } from "./leg-cache";
import { pendingRetry } from "./PlannerPage";
import {
  draft,
  GRAPH,
  leg,
  MAPS,
  POI_A,
  POI_B,
  POIS,
  PLAN,
  ROUTE,
  SITE_A,
  SITES,
  validity,
  version,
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
      const ends = [
        Number(url.searchParams.get("from")),
        ...url.searchParams.getAll("via").map(Number),
        Number(url.searchParams.get("to")),
      ];
      const nodes: number[] = [ends[0] ?? 0];
      for (let k = 0; k + 1 < ends.length; k += 1) {
        const a = ends[k] ?? 0;
        const b = ends[k + 1] ?? 0;
        nodes.push(...(a <= b ? range(a, b) : range(b, a).reverse()).slice(1));
      }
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

/** The route with r1 published, and r1's validity on the current version. */
const published = (v: ReturnType<typeof validity>) => ({
  [`GET /v1/sites/${SITE_A}/routes/${ROUTE}`]: () => ({
    body: {
      id: ROUTE,
      siteId: SITE_A,
      name: "Morning round",
      latestVersion: 1,
      versions: [version(1)],
    },
  }),
  [`GET /v1/sites/${SITE_A}/routes/${ROUTE}/versions/1`]: () => ({
    body: { ...version(1), validity: v },
  }),
});

const NEEDS_REPLAN = validity("needs_replan", {
  reasons: [{ code: "hop_missing", leg: 0, a: 0, b: 1 }],
});

afterEach(() => {
  unmountApp();
  canvas.props = null;
  pendingRetry.ms = 10_000;
  RETRY_MS.value = 5000;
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
        "route-stop-ring",
        "route-vias",
        "route-locks",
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

    it("hides Take over from a site manager while someone else's lease runs", async () => {
      routes("0e000000-0000-4000-8000-0000000000ff");
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}`,
        me: persona("site-manager"),
        features: productionFeatures,
      });
      await expect.element(page.getByText("Being edited by Ana Manager.")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Take over" })).not.toBeInTheDocument();
    });

    it("shows a viewer the published route and its validity, with nothing to change", async () => {
      const api = routes(null, published(NEEDS_REPLAN));
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}`,
        me: persona("viewer"),
        features: productionFeatures,
      });
      await expect.element(page.getByText("Needs re-plan")).toBeVisible();
      await expect
        .element(page.getByText("Leg 1: hop 0 → 1 is no longer on the map in that direction."))
        .toBeVisible();
      await expect.element(page.getByRole("img", { name: /1 stops/ })).toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: /^1\. Pump P-1/ })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Auto-plan" })).not.toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: /Publish/ })).not.toBeInTheDocument();
      await expect.element(page.getByText(/Plans are not kept/)).not.toBeInTheDocument();
      await expect
        .element(page.getByRole("link", { name: "Open in map editor" }))
        .not.toBeInTheDocument();
      // The on-screen numbers are the stored version's (G9): 4 m, 0:08 min.
      await expect.element(page.getByText("4 m")).toBeVisible();
      await expect.element(page.getByText("0:08 min")).toBeVisible();
      canvas.props?.onClick({ x: 4, y: 0, pick: { layer: "poi", poiId: POI_B } });
      await expect.element(page.getByRole("img", { name: /1 stops/ })).toBeInTheDocument();
      expect(api.calls.some((c) => c.method === "POST")).toBe(false);
      await expectNoAxeViolations();
    });

    it("lets an operator plan from the published route, with the speed note", async () => {
      routes(null, {
        ...published(
          validity("valid", {
            notes: [
              {
                code: "speed_changed",
                hops: [{ leg: 0, a: 0, b: 1, speedBefore: 0.5, speedAfter: 0.33 }],
                timeBefore: 8,
                timeAfter: 12,
              },
            ],
          }),
        ),
      });
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}`,
        me: persona("operator"),
        features: productionFeatures,
      });
      await expect.element(page.getByText("Valid", { exact: true })).toBeVisible();
      await expect
        .element(page.getByText("Speed changed on 1 hop; travel time 0:08 min → 0:12 min"))
        .toBeVisible();
      await expect
        .element(page.getByText("Plans are not kept. Ask a site manager to save a route."))
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Auto-plan" })).toBeVisible();
      await expect.element(page.getByRole("checkbox", { name: "Stop at Valve V-2" })).toBeVisible();
    });

    it("links route editors who manage maps to the map editor", async () => {
      routes(persona("tenant-admin").person.id);
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      await expect
        .element(page.getByRole("link", { name: "Open in map editor" }))
        .toHaveAttribute("href", `/maps/${SITE_A}/edit`);
    });

    it("refreshes every leg after a map publish, retrying while tables are pending", async () => {
      pendingRetry.ms = 50;
      let pending = 1;
      const api = routes(persona("tenant-admin").person.id, {
        [`POST /v1/sites/${SITE_A}/routes/${ROUTE}/draft`]: () => ({
          body: draft(persona("tenant-admin").person.id, {
            ...DOC,
            legs: { ...DOC.legs, versionNumber: 1 },
          }),
        }),
        [`GET /v1/sites/${SITE_A}/map-versions/2/route-leg`]: (_b, url) => {
          if (pending > 0) {
            pending -= 1;
            return problem("route-tables-pending", 503);
          }
          const from = Number(url.searchParams.get("from"));
          const to = Number(url.searchParams.get("to"));
          const nodes = from <= to ? range(from, to) : range(to, from).reverse();
          // Same nodes everywhere; leg 1 and the last leg (into the end dock) get another anchor.
          const anchors =
            (from === 0 && to === 1) || (from === 2 && to === 0) ? [...nodes] : [nodes.at(-1) ?? 0];
          return { body: { ...leg(nodes), anchors, anchorCount: 1, warnings: [], caveats: [] } };
        },
      });
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      await expect
        .element(page.getByText("Map version 2 was published. Refreshing legs.").first())
        .toBeVisible();
      await expect.element(page.getByText("Check these legs before publishing")).toBeVisible();
      await expect.element(page.getByText("Leg 1 changed on version 2").first()).toBeVisible();
      await expect.element(page.getByText("Leg 3 changed on version 2")).toBeVisible();
      await expect.element(page.getByText("Leg 2 changed on version 2")).not.toBeInTheDocument();
      await expect
        .element(page.getByText("Map version 2 was published. Refreshing legs."))
        .not.toBeInTheDocument();
      // One refused lookup, then the three legs.
      expect(api.calls.filter((c) => c.path.endsWith("/route-leg")).length).toBe(4);
    });

    it("lists the stops a plan drops, with their reasons", async () => {
      routes(persona("tenant-admin").person.id, {
        [`POST /v1/sites/${SITE_A}/route-plans`]: () => ({ status: 202, body: { planId: PLAN } }),
        [`GET /v1/sites/${SITE_A}/route-plans/${PLAN}`]: () => ({
          body: {
            id: PLAN,
            state: "ok_with_warnings",
            reason: null,
            result: {
              version: { number: 2, id: "7e000000-0000-4000-8000-000000000001" },
              stops: [
                { kind: "start", poiId: null, nodeId: 0 },
                { kind: "poi", poiId: POI_A, nodeId: 1 },
                { kind: "end", poiId: null, nodeId: 0 },
              ],
              legs: [
                { ...leg([0, 1]), from: 0, to: 1 },
                { ...leg([1, 0]), from: 1, to: 2 },
              ],
              totals: { lengthM: 4, travelTimeS: 8 },
              dropped: [
                {
                  poiId: POI_B,
                  nodeId: 2,
                  reason: "unreachable",
                  message: "Valve V-2 (node 2) can't be reached from the start dock.",
                },
              ],
            },
          },
        }),
      });
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      await page.getByRole("button", { name: "Auto-plan" }).click();
      await expect.element(page.getByText("The plan dropped some stops")).toBeVisible();
      await expect
        .element(page.getByText("Valve V-2 (node 2) can't be reached from the start dock."))
        .toBeVisible();
      await expect.element(page.getByRole("img", { name: /1 stops/ })).toBeInTheDocument();
      await expect.element(page.getByText("4 m")).toBeVisible();
    });

    it("picks POIs and moves stops with the keyboard", async () => {
      routes(persona("tenant-admin").person.id, {
        [`POST /v1/sites/${SITE_A}/routes/${ROUTE}/draft`]: () => ({
          body: draft(persona("tenant-admin").person.id, { ...DOC, stops: [{ poiId: POI_A }] }),
        }),
      });
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      const valve = page.getByRole("checkbox", { name: "Stop at Valve V-2" });
      await expect.element(valve).toBeVisible();
      (valve.element() as HTMLElement).focus();
      await userEvent.keyboard(" ");
      await expect.element(page.getByRole("img", { name: /2 stops/ })).toBeInTheDocument();
      const up = page.getByRole("button", { name: "Move Valve V-2 up" });
      await expect.element(up).toBeVisible();
      (up.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByRole("button", { name: "Move Valve V-2 down" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: /^1\. Valve V-2/ })).toBeVisible();
      const down = page.getByRole("button", { name: "Move Valve V-2 down" });
      (down.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByRole("button", { name: "Move Pump P-1 down" })).toBeVisible();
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

const legCalls = (api: ReturnType<typeof stubApi>) =>
  api.calls.filter((c) => c.path.endsWith("/route-leg")).length;
const legUrls = (api: ReturnType<typeof stubApi>) =>
  api.spy.mock.calls
    .map((c) => {
      const input = c[0];
      return input instanceof Request ? input.url : String(input);
    })
    .filter((u) => u.includes("/route-leg"));

describe("route editing (F-17b)", () => {
  beforeEach(() => {
    document.documentElement.dataset.theme = "dark";
  });

  const open = async (extra: Parameters<typeof stubApi>[0] = {}) => {
    const api = routes(persona("tenant-admin").person.id, extra);
    renderApp({
      path: `/routes/${SITE_A}/${ROUTE}`,
      me: persona("tenant-admin"),
      features: productionFeatures,
    });
    await expect.element(page.getByText("0 legs locked · 0 via-points")).toBeVisible();
    return api;
  };

  it("adds a via-point from the list: the leg locks and is looked up through it", async () => {
    const api = await open();
    await page.getByRole("button", { name: "Add via-point" }).first().click();
    await expect.element(page.getByRole("region", { name: /Add a via-point/ })).toBeVisible();
    await page.getByRole("button", { name: "node 2" }).click();
    await expect.element(page.getByText("1 leg locked · 1 via-point")).toBeVisible();
    await expect.element(page.getByText("via node 2")).toBeVisible();
    expect(legUrls(api).some((u) => u.includes("from=0") && u.includes("via=2"))).toBe(true);
    const layers = (canvas.props as EditorCanvasProps).extraLayers ?? [];
    expect(layers.find((l) => l.id === "route-vias")?.props.data).toEqual([{ x: 4, y: 0 }]);
    await expectNoAxeViolations();
  });

  it("adds a via-point by clicking a node on the map once armed", async () => {
    await open();
    await page.getByRole("button", { name: "Add via-point" }).nth(1).click();
    const armed = canvas.props as EditorCanvasProps;
    expect(armed.locked.has("graph")).toBe(false);
    armed.onClick({ x: 0, y: 0, pick: { layer: "node", nodeId: 0 } });
    await expect.element(page.getByText("1 leg locked · 1 via-point")).toBeVisible();
    expect((canvas.props as EditorCanvasProps).locked.has("graph")).toBe(true);
  });

  it("Escape disarms Add via-point", async () => {
    await open();
    await page.getByRole("button", { name: "Add via-point" }).first().click();
    expect((canvas.props as EditorCanvasProps).locked.has("graph")).toBe(false);
    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("region", { name: /Add a via-point/ }))
      .not.toBeInTheDocument();
    expect((canvas.props as EditorCanvasProps).locked.has("graph")).toBe(true);
  });

  it("unlocks a locked leg when the stop before it is removed, says so, and undo brings it back", async () => {
    await open();
    await page.getByRole("button", { name: "Lock the leg to Valve V-2" }).click();
    await expect.element(page.getByText("1 leg locked · 0 via-points")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Re-plan unlocked" })).toBeVisible();
    await page.getByRole("button", { name: "Remove Pump P-1" }).click();
    await expect.element(page.getByText("Leg into Valve V-2 unlocked.")).toBeVisible();
    await expect.element(page.getByText("0 legs locked · 0 via-points")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Auto-plan" })).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).click();
    await expect.element(page.getByText("1 leg locked · 0 via-points")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Move Pump P-1 up" })).toBeVisible();
    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    await expect.element(page.getByText("0 legs locked · 0 via-points")).toBeVisible();
  });

  it("disables the plan when every stop and the end are locked", async () => {
    await open();
    await page.getByRole("button", { name: "Lock the leg to Pump P-1" }).click();
    await page.getByRole("button", { name: "Lock the leg to Valve V-2" }).click();
    await page.getByRole("button", { name: "Lock the leg to Node 0 · home" }).click();
    await expect
      .element(page.getByRole("button", { name: "Re-plan unlocked" }))
      .toHaveAttribute("aria-disabled", "true");
    await page.getByRole("button", { name: "Unlock all" }).click();
    await expect.element(page.getByText("All legs unlocked.")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Auto-plan" })).toBeVisible();
  });

  it("re-plans with the intent and keeps a chain the plan could not drive, marked not planned", async () => {
    const result = {
      outcome: "ok_with_warnings",
      version: { number: 2, id: "v2" },
      stops: [
        { kind: "start", poiId: null, nodeId: 0, arrivalS: 0 },
        { kind: "end", poiId: null, nodeId: 0, arrivalS: 0, locked: false, via: [] },
      ],
      legs: [{ ...leg([0]), from: 0, to: 1, anchorCount: 0, warnings: [], caveats: [] }],
      totals: { lengthM: 0, travelTimeS: 0 },
      dropped: [
        {
          poiId: POI_A,
          nodeId: 1,
          reason: "chain_dropped",
          message: "Pump P-1 was left out with its locked chain: node 2 can't be reached",
        },
        {
          poiId: POI_B,
          nodeId: 2,
          reason: "chain_dropped",
          message: "Valve V-2 was left out with its locked chain: node 2 can't be reached",
        },
      ],
      engine: { chains: true },
      warnings: [],
    };
    const api = await open({
      [`POST /v1/sites/${SITE_A}/route-plans`]: () => ({ status: 202, body: { planId: PLAN } }),
      [`GET /v1/sites/${SITE_A}/route-plans/${PLAN}`]: () => ({
        body: { id: PLAN, state: "ok_with_warnings", reason: null, result },
      }),
    });
    await page.getByRole("button", { name: "Lock the leg to Valve V-2" }).click();
    await page.getByRole("button", { name: "Re-plan unlocked" }).click();
    const sent = api.calls.find((c) => c.method === "POST" && c.path.endsWith("/route-plans"))
      ?.body as { stops: { poiId: string; locked?: boolean }[] };
    expect(sent.stops).toEqual([{ poiId: POI_A }, { poiId: POI_B, locked: true }]);
    await expect
      .element(page.getByText(/Not planned: Valve V-2 was left out with its locked chain/))
      .toBeVisible();
    await expect.element(page.getByText("1 leg locked · 0 via-points")).toBeVisible();
    await page.getByRole("button", { name: "Remove chain" }).first().click();
    await expect.element(page.getByText("Pick POIs on the map or from the list.")).toBeVisible();
  });

  it("says an out-of-date planner service apart from other failures", async () => {
    await open({
      [`POST /v1/sites/${SITE_A}/route-plans`]: () => ({ status: 202, body: { planId: PLAN } }),
      [`GET /v1/sites/${SITE_A}/route-plans/${PLAN}`]: () => ({
        body: { id: PLAN, state: "failed", reason: "engine_outdated", result: null },
      }),
    });
    await page.getByRole("button", { name: "Auto-plan" }).click();
    await expect.element(page.getByText(/The planner service is out of date/)).toBeVisible();
  });

  it("retries a leg lookup refused with 429", async () => {
    RETRY_MS.value = 10;
    let refused = 0;
    const api = routes(persona("tenant-admin").person.id, {
      [`GET /v1/sites/${SITE_A}/map-versions/2/route-leg`]: (_b, url) => {
        if (url.searchParams.getAll("via").length > 0 && refused < 2) {
          refused += 1;
          return problem("rate-limited", 429);
        }
        return { body: { ...leg([0, 1, 2, 1]), anchorCount: 1, warnings: [], caveats: [] } };
      },
    });
    renderApp({
      path: `/routes/${SITE_A}/${ROUTE}`,
      me: persona("tenant-admin"),
      features: productionFeatures,
    });
    await page.getByRole("button", { name: "Add via-point" }).first().click();
    await page.getByRole("button", { name: "node 2" }).click();
    await expect.poll(() => refused).toBe(2);
    await expect.poll(() => legCalls(api)).toBeGreaterThanOrEqual(3);
    await expect.element(page.getByText("via node 2")).toBeVisible();
    await expect
      .element(page.getByText("Legs could not be refreshed. Try again."))
      .not.toBeInTheDocument();
  });

  it("undoes a via-point from the cache, and a late lookup never overwrites the undo", async () => {
    const api = await open();
    await page.getByRole("button", { name: "Add via-point" }).first().click();
    await page.getByRole("button", { name: "node 2" }).click();
    await expect.element(page.getByText("1 leg locked · 1 via-point")).toBeVisible();
    const after = legCalls(api);
    await page.getByRole("button", { name: "Undo" }).click();
    await expect.element(page.getByText("0 legs locked · 0 via-points")).toBeVisible();
    // The legs before the via-point were the draft's own: looked up from the cache.
    expect(legCalls(api)).toBe(after);
    // Redo, then undo again before a slow lookup answers: the undo stands.
    await page.getByRole("button", { name: "Redo" }).click();
    await expect.element(page.getByText("1 leg locked · 1 via-point")).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).click();
    await expect.element(page.getByText("0 legs locked · 0 via-points")).toBeVisible();
  });

  it("compares with r1 on the same Map, and after a re-map lists stops and distances only", async () => {
    await open(published(validity("valid")));
    await page.getByRole("button", { name: "Compare with r1" }).click();
    const panel = page.getByRole("region", { name: "Compare with r1" });
    await expect.element(panel.getByText("Added: Valve V-2")).toBeVisible();
    await expect.element(panel.getByText(/Draft · .* r1 \(dashed\)/)).toBeVisible();
    await expectNoAxeViolations();
    await panel.getByRole("button", { name: "Close compare" }).click();
    await expect.element(panel).not.toBeInTheDocument();
  });

  it("after a re-map compares stops and distances only", async () => {
    await open(published(validity("map_replaced")));
    await page.getByRole("button", { name: "Compare with r1" }).click();
    const panel = page.getByRole("region", { name: "Compare with r1" });
    await expect.element(panel.getByText("r1 was planned on a replaced Map.")).toBeVisible();
    await expect.element(panel.getByText(/Travel time/)).not.toBeInTheDocument();
  });

  it("warns an operator before leaving a tried plan with edits (CUJ 5)", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    routes(null);
    renderApp({
      path: `/routes/${SITE_A}/new`,
      me: persona("operator"),
      features: productionFeatures,
    });
    await page.getByRole("checkbox", { name: "Stop at Pump P-1" }).click();
    await page.getByRole("link", { name: "Routes" }).first().click();
    await expect.poll(() => confirm.mock.calls.length).toBeGreaterThan(0);
    await expect.element(page.getByRole("heading", { name: "Try a plan" })).toBeVisible();
    confirm.mockRestore();
  });
});
