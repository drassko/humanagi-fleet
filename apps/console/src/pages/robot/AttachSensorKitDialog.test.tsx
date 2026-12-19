// Synthetic test data: not real tenants, sites, robots or sensors (CLAUDE.md §5.2).
/**
 * The attach dialog (F-11, item 24): the pool with kits for other models
 * listed and not choosable, attaching a fitting kit, a refusal shown in
 * the dialog, and a pool that fails to load.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { problem, stubApi } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import { FLEET_RESPONSE, FLEET_ROBOTS, SERVER_TIME } from "../fleet/fixtures/synthetic/fleet";
import { KIT, POOL } from "./fixtures/synthetic/sensor-kit";

const admin = personaById("tenant-admin")?.me;
const q01 = FLEET_ROBOTS.find((x) => x.name === "Q-01");
if (q01 === undefined || admin === undefined) throw new Error("fixtures");
const KIT_PATH = `/v1/sites/${q01.siteId}/robots/${q01.id}/sensor-kit`;

type Answer = () => { status?: number; body?: unknown };

function routes(put: Answer, pool: Answer = () => ({ body: { items: POOL, nextCursor: null } })) {
  const FLEET_ONLY = new Set(["id", "name", "siteId", "role", "model", "latestStop"]);
  return stubApi({
    "GET /v1/fleet": () => ({ body: { ...FLEET_RESPONSE, robots: [q01] } }),
    [`GET /v1/sites/${q01?.siteId}/robots/${q01?.id}/state`]: () => ({
      body: {
        ...Object.fromEntries(Object.entries(q01 ?? {}).filter(([k]) => !FLEET_ONLY.has(k))),
        serverTime: SERVER_TIME,
        online: true,
        missionResult: null,
        errorMessage: null,
        pose: null,
        latestCommands: { stopRequest: null, endMission: null, reset: null },
      },
    }),
    [`GET ${KIT_PATH}`]: () => ({ body: null }),
    [`GET /v1/sites/${q01?.siteId}/sensor-kits/pool`]: pool,
    [`PUT ${KIT_PATH}`]: put,
  });
}

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

describe("the attach sensor kit dialog", () => {
  it("lists the pool, keeps kits for other models out of reach, and attaches a fitting one", async () => {
    const api = routes(() => ({ body: KIT }));
    renderApp({ path: `/fleet/${q01.id}`, me: admin, features: productionFeatures });
    await page.getByRole("button", { name: "Attach sensor kit" }).click();
    await expect
      .element(page.getByRole("dialog", { name: "Attach a sensor kit to Q-01" }))
      .toBeVisible();
    await expect.element(page.getByText("Fits G1 only")).toBeVisible();
    expect(page.getByRole("button", { name: "Attach Guide kit 1" }).elements()).toHaveLength(0);
    await page.getByRole("button", { name: "Attach A2-W kit 2" }).click();
    await vi.waitFor(() => {
      expect(api.calls.filter((c) => c.method === "PUT" && c.path === KIT_PATH)).toEqual([
        { method: "PUT", path: KIT_PATH, body: { assignmentId: POOL[0]?.assignmentId } },
      ]);
    });
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows a refusal in the dialog, object first", async () => {
    routes(() => problem("robot-has-kit", 409));
    renderApp({ path: `/fleet/${q01.id}`, me: admin, features: productionFeatures });
    await page.getByRole("button", { name: "Attach sensor kit" }).click();
    await page.getByRole("button", { name: "Attach A2-W kit 2" }).click();
    await expect
      .element(page.getByText("Robot already has a sensor kit. Detach it first."))
      .toBeVisible();
  });

  it("says so when the pool fails to load, instead of showing an empty pool", async () => {
    routes(
      () => ({ body: KIT }),
      () => problem("internal", 500),
    );
    renderApp({ path: `/fleet/${q01.id}`, me: admin, features: productionFeatures });
    await page.getByRole("button", { name: "Attach sensor kit" }).click();
    await expect
      .element(page.getByText("Sensor kit pool not loaded. Close this dialog and try again."))
      .toBeVisible();
    expect(page.getByText(/none in the pool/).elements()).toHaveLength(0);
  });
});
