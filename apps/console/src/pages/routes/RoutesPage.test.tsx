// Synthetic test data: not real tenants, sites or routes (CLAUDE.md §5.2).
/**
 * The Routes page by role and theme (F-17a plan item 16): validity as an icon and a word,
 * New route for route editors, Try a plan for people who plan but don't edit; the list reloads
 * on `site.route.changed`; a route is created from the keyboard; axe.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { productionFeatures } from "../../features";
import { expectNoAxeViolations } from "../../test/axe";
import { stubApi } from "../../test/fake-api";
import { fakeLive } from "../../test/fake-live";
import { renderApp, unmountApp } from "../../test/render-app";
import { MAPS, ROUTE, SITE_A, SITES, validity, version } from "./fixtures/synthetic/routes";

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

const item = (id: string, name: string, state: Parameters<typeof validity>[0] | null) => ({
  id,
  name,
  latestVersion: state === null ? null : version(1),
  validity: state === null ? null : validity(state),
  holder: null,
  createdAt: "2026-12-23T09:00:00.000Z",
});

function routes(extra: Parameters<typeof stubApi>[0] = {}) {
  return stubApi({
    "GET /v1/sites": () => ({ body: SITES }),
    [`GET /v1/sites/${SITE_A}/maps`]: () => ({ body: MAPS }),
    [`GET /v1/sites/${SITE_A}/routes`]: () => ({
      body: {
        items: [
          item(ROUTE, "Morning round", "valid"),
          item("7a000000-0000-4000-8000-000000000002", "Evening round", "needs_replan"),
          item("7a000000-0000-4000-8000-000000000003", "Night round", "evaluating"),
          item("7a000000-0000-4000-8000-000000000004", "Old round", "map_replaced"),
          item("7a000000-0000-4000-8000-000000000005", "Draft round", null),
          item("7a000000-0000-4000-8000-000000000006", "Lost round", "no_map"),
          item("7a000000-0000-4000-8000-000000000007", "Big round", "tables_unavailable"),
        ],
      },
    }),
    ...extra,
  });
}

afterEach(() => unmountApp());

for (const theme of ["dark", "light"] as const) {
  describe(`the Routes page (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("lists routes with their validity in words, and lets a tenant admin create one", async () => {
      routes();
      renderApp({
        path: `/routes/${SITE_A}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      await expect.element(page.getByRole("link", { name: "Morning round" })).toBeVisible();
      await expect.element(page.getByText("Valid", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Needs re-plan")).toBeVisible();
      await expect.element(page.getByText("Checking")).toBeVisible();
      await expect.element(page.getByText("Map replaced")).toBeVisible();
      await expect.element(page.getByText("Not published")).toBeVisible();
      await expect.element(page.getByText("No map")).toBeVisible();
      await expect.element(page.getByText("Tables unavailable")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "New route" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Try a plan" }))
        .not.toBeInTheDocument();
      await expectNoAxeViolations();
    });

    it("offers an operator Try a plan, and a viewer neither action", async () => {
      routes();
      renderApp({
        path: `/routes/${SITE_A}`,
        me: persona("operator"),
        features: productionFeatures,
      });
      await expect.element(page.getByRole("button", { name: "Try a plan" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "New route" })).not.toBeInTheDocument();
      unmountApp();
      routes();
      renderApp({ path: `/routes/${SITE_A}`, me: persona("viewer"), features: productionFeatures });
      await expect.element(page.getByRole("link", { name: "Morning round" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Try a plan" }))
        .not.toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: "New route" })).not.toBeInTheDocument();
    });
    it("reloads the list on site.route.changed", async () => {
      const api = routes();
      const live = fakeLive();
      renderApp({
        path: `/routes/${SITE_A}`,
        me: persona("viewer"),
        features: productionFeatures,
        live,
      });
      await expect.element(page.getByRole("link", { name: "Morning round" })).toBeVisible();
      const lists = () => api.calls.filter((c) => c.path === `/v1/sites/${SITE_A}/routes`).length;
      const before = lists();
      live.last().event({ type: "site.route.changed", siteId: SITE_A, routeId: ROUTE });
      await expect.poll(lists).toBe(before + 1);
    });

    it("creates a route from the keyboard", async () => {
      const api = routes({
        [`POST /v1/sites/${SITE_A}/routes`]: () => ({
          status: 201,
          body: { id: ROUTE, name: "Pump round" },
        }),
      });
      renderApp({
        path: `/routes/${SITE_A}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      const name = page.getByLabelText("New route name");
      await expect.element(name).toBeVisible();
      (name.element() as HTMLElement).focus();
      await userEvent.keyboard("Pump round{Enter}");
      await expect
        .poll(() => api.calls.find((c) => c.method === "POST" && c.path.endsWith("/routes"))?.body)
        .toEqual({ name: "Pump round" });
    });
  });
}
