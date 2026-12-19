// Synthetic test data: not real tenants, sites, robots or sensors (CLAUDE.md §5.2).
/**
 * The robot page's sensor platform panel (F-11, item 24) in both themes: a
 * kit slot by slot with its markers, the empty state, the controls only for
 * robots.manage, detach with its confirm step, and the refetch on
 * robot.sensors.changed.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { stubApi, type Handler } from "../../test/fake-api";
import { fakeLive } from "../../test/fake-live";
import { renderApp, unmountApp } from "../../test/render-app";
import { FLEET_RESPONSE, FLEET_ROBOTS, SERVER_TIME } from "../fleet/fixtures/synthetic/fleet";
import { KIT } from "./fixtures/synthetic/sensor-kit";

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};
const q01 = FLEET_ROBOTS.find((x) => x.name === "Q-01");
if (q01 === undefined) throw new Error("Q-01");
const KIT_PATH = `/v1/sites/${q01.siteId}/robots/${q01.id}/sensor-kit`;

function routes(kit: Handler) {
  const FLEET_ONLY = new Set(["id", "name", "siteId", "role", "model", "latestStop"]);
  const state = {
    ...Object.fromEntries(Object.entries(q01 ?? {}).filter(([k]) => !FLEET_ONLY.has(k))),
    serverTime: SERVER_TIME,
    online: true,
    missionResult: null,
    errorMessage: null,
    pose: null,
    latestCommands: { stopRequest: null, endMission: null, reset: null },
  };
  return stubApi({
    "GET /v1/fleet": () => ({ body: { ...FLEET_RESPONSE, robots: [q01] } }),
    [`GET /v1/sites/${q01?.siteId}/robots/${q01?.id}/state`]: () => ({ body: state }),
    [`GET ${KIT_PATH}`]: kit,
    [`DELETE ${KIT_PATH}`]: () => ({ status: 204 }),
  });
}

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the sensor platform panel (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("shows the kit slot by slot, read-only for a viewer", async () => {
      routes(() => ({ body: KIT }));
      renderApp({ path: `/fleet/${q01.id}`, me: persona("viewer"), features: productionFeatures });
      await expect.element(page.getByText("A2-W kit 1")).toBeVisible();
      await expect.element(page.getByText("Optris PI 400")).toBeVisible();
      await expect.element(page.getByText("SYN-T1")).toBeVisible();
      await expect.element(page.getByText("Calibration on record · 2026-11-02")).toBeVisible();
      await expect.element(page.getByText("Empty slot")).toBeVisible();
      await expect.element(page.getByText("Asset tag")).toBeVisible();
      await expect.element(page.getByText("Model not confirmed")).toBeVisible();
      expect(page.getByText("Mount not confirmed").elements().length).toBe(3);
      expect(page.getByRole("button", { name: "Detach sensor kit" }).elements()).toHaveLength(0);
    });

    it("shows the empty state, with Attach only for robots.manage", async () => {
      routes(() => ({ body: null }));
      renderApp({ path: `/fleet/${q01.id}`, me: persona("viewer"), features: productionFeatures });
      await expect.element(page.getByText("Sensor kit: none attached")).toBeVisible();
      expect(page.getByRole("button", { name: "Attach sensor kit" }).elements()).toHaveLength(0);
      unmountApp();
      routes(() => ({ body: null }));
      renderApp({
        path: `/fleet/${q01.id}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      await expect.element(page.getByRole("button", { name: "Attach sensor kit" })).toBeVisible();
    });

    it("detaches after the confirm step", async () => {
      const api = routes(() => ({ body: KIT }));
      renderApp({
        path: `/fleet/${q01.id}`,
        me: persona("tenant-admin"),
        features: productionFeatures,
      });
      await page.getByRole("button", { name: "Detach sensor kit" }).click();
      await expect
        .element(page.getByRole("alertdialog", { name: "Detach the sensor kit from Q-01?" }))
        .toBeVisible();
      expect(api.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
      await page.getByRole("button", { name: "Detach the kit" }).click();
      await vi.waitFor(() => {
        expect(api.calls.filter((c) => c.method === "DELETE" && c.path === KIT_PATH)).toHaveLength(
          1,
        );
      });
    });
  });
}

describe("the sensor platform panel's live refresh", () => {
  it("refetches on robot.sensors.changed for the robot", async () => {
    const live = fakeLive();
    const api = routes(() => ({ body: null }));
    renderApp({
      path: `/fleet/${q01.id}`,
      me: persona("viewer"),
      features: productionFeatures,
      live,
    });
    await expect.element(page.getByText("Sensor kit: none attached")).toBeVisible();
    const reads = () => api.calls.filter((c) => c.method === "GET" && c.path === KIT_PATH).length;
    const before = reads();
    live.last().event({ type: "robot.sensors.changed", siteId: q01.siteId, robotId: q01.id });
    await vi.waitFor(() => {
      expect(reads()).toBeGreaterThan(before);
    });
  });
});
