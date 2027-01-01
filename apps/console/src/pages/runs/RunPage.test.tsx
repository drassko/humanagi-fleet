// Synthetic test data: not real tenants, sites, robots or routes (CLAUDE.md §5.2).
/** One dispatched run's page (F-18a design §7): status, reason sentence, what was sent. */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { expectNoAxeViolations } from "../../test/axe";
import { stubApi } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import { FLEET_ROBOTS, SERVER_TIME } from "../fleet/fixtures/synthetic/fleet";

const FIRST = FLEET_ROBOTS[0];
if (FIRST === undefined) throw new Error("no fleet fixture");
import { ROUTE, SITE_A, SITES } from "../routes/fixtures/synthetic/routes";

const viewerPersona = personaById("viewer");
if (viewerPersona === undefined) throw new Error("viewer");
const viewer = viewerPersona.me;
const ROBOT = { ...FIRST, siteId: SITE_A, name: "Q-07" };
const RUN = "4d000000-0000-4000-8000-000000000002";

function stack(run: Record<string, unknown>) {
  return stubApi({
    "GET /v1/sites": () => ({ body: SITES }),
    "GET /v1/fleet": () => ({
      body: { serverTime: SERVER_TIME, sites: [], robots: [ROBOT], truncated: false },
    }),
    [`GET /v1/sites/${SITE_A}/runs/${RUN}`]: () => ({
      body: {
        id: RUN,
        robotId: ROBOT.id,
        missionStatus: "failed",
        missionReason: "delivery_rejected_hash_mismatch",
        missionEndedAt: "2026-12-23T10:01:00.000Z",
        dataStatus: "awaiting_files",
        routeId: ROUTE,
        routeName: "Morning round",
        routeVersion: 3,
        mapVersion: 9,
        thermalRange: "150-900",
        delivery: {
          state: "rejected",
          reason: "hash_mismatch",
          deadline: "2026-12-23T10:02:00.000Z",
        },
        versionOnRobot: null,
        sent: {
          captures: [
            {
              stop: 1,
              poiId: "7b000000-0000-4000-8000-000000000001",
              step: 1,
              slot: "thermal",
              action: "capture",
              values: { emissivity: 0.95, frames: 1 },
            },
          ],
          thermalRange: "150-900",
        },
        dispatchedBy: { personId: "0e000000-0000-4000-8000-000000000001", name: "Oli Operator" },
        createdAt: "2026-12-23T10:00:00.000Z",
        ...run,
      },
    }),
  });
}

afterEach(() => unmountApp());

for (const theme of ["dark", "light"] as const) {
  describe(`a dispatched run (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("says why it failed and lists what was sent", async () => {
      stack({});
      renderApp({
        path: `/routes/${SITE_A}/runs/${RUN}`,
        me: viewer,
        features: productionFeatures,
      });
      await expect.element(page.getByText("Run failed")).toBeVisible();
      await expect
        .element(
          page.getByText(
            /Q-07 refused the files: a file the robot fetched did not match what was sent\./,
          ),
        )
        .toBeVisible();
      await expect.element(page.getByText("Refused by the robot")).toBeVisible();
      await expect.element(page.getByText("emissivity 0.95 · frames 1")).toBeVisible();
      await expect.element(page.getByRole("link", { name: "Morning round · r3" })).toBeVisible();
      await expectNoAxeViolations();
    });

    it("shows a completed run's version on the robot", async () => {
      stack({
        missionStatus: "completed",
        missionReason: null,
        delivery: { state: "written", reason: null, deadline: "2026-12-23T10:02:00.000Z" },
        versionOnRobot: 9,
      });
      renderApp({
        path: `/routes/${SITE_A}/runs/${RUN}`,
        me: viewer,
        features: productionFeatures,
      });
      await expect.element(page.getByText("Completed", { exact: true })).toBeVisible();
      await expect.element(page.getByText("On the robot")).toBeVisible();
      expect(page.getByText("v9").elements().length).toBeGreaterThan(0);
    });
  });
}
