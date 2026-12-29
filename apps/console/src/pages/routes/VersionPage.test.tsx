// Synthetic test data: not real tenants, sites or routes (CLAUDE.md §5.2).
/** A route version's page (F-17a plan item 20): its legs, and its validity with reasons or notes. */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { expectNoAxeViolations } from "../../test/axe";
import { stubApi } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import { MAPS, ROUTE, SITE_A, SITES, validity, version } from "./fixtures/synthetic/routes";

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

function routes(v: ReturnType<typeof validity>) {
  return stubApi({
    "GET /v1/sites": () => ({ body: SITES }),
    [`GET /v1/sites/${SITE_A}/maps`]: () => ({ body: MAPS }),
    [`GET /v1/sites/${SITE_A}/routes/${ROUTE}`]: () => ({
      body: { id: ROUTE, siteId: SITE_A, name: "Morning round", latestVersion: 1, versions: [] },
    }),
    [`GET /v1/sites/${SITE_A}/routes/${ROUTE}/versions/1`]: () => ({
      body: { ...version(1), validity: v },
    }),
  });
}

afterEach(() => unmountApp());

for (const theme of ["dark", "light"] as const) {
  describe(`a route version (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("lists the reasons a re-plan is needed", async () => {
      routes(validity("needs_replan", { reasons: [{ code: "hop_missing", leg: 0, a: 0, b: 1 }] }));
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}/versions/1`,
        me: persona("viewer"),
        features: productionFeatures,
      });
      await expect.element(page.getByText("Needs re-plan")).toBeVisible();
      await expect
        .element(page.getByText("Leg 1: hop 0 → 1 is no longer on the map in that direction."))
        .toBeVisible();
      await expectNoAxeViolations();
    });

    it("shows a speed change as a note on a valid route", async () => {
      routes(
        validity("valid", {
          notes: [
            {
              code: "speed_changed",
              hops: [{ leg: 0, a: 0, b: 1, speedBefore: 0.5, speedAfter: 0.3 }],
              timeBefore: 8,
              timeAfter: 10,
            },
          ],
        }),
      );
      renderApp({
        path: `/routes/${SITE_A}/${ROUTE}/versions/1`,
        me: persona("viewer"),
        features: productionFeatures,
      });
      await expect.element(page.getByText("Valid", { exact: true })).toBeVisible();
      await expect
        .element(page.getByText("Speed changed on 1 hop; travel time 0:08 min → 0:10 min"))
        .toBeVisible();
    });
  });
}
