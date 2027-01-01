// Synthetic test data: not real tenants, sites, robots or routes (CLAUDE.md §5.2).
/**
 * The Dispatch dialog on a route version (F-18a design §7): hidden without
 * robots.command; a refusal shown before anything is sent; a dispatch by
 * keyboard, then the run notice following the run live.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { productionFeatures } from "../../features";
import { expectNoAxeViolations } from "../../test/axe";
import { stubApi } from "../../test/fake-api";
import { fakeLive } from "../../test/fake-live";
import { renderApp, unmountApp } from "../../test/render-app";
import { FLEET_ROBOTS, SERVER_TIME } from "../fleet/fixtures/synthetic/fleet";

const FIRST = FLEET_ROBOTS[0];
if (FIRST === undefined) throw new Error("no fleet fixture");
import { MAPS, ROUTE, SITE_A, SITES, validity, version } from "./fixtures/synthetic/routes";

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

const ROBOT = {
  ...FLEET_ROBOTS[0],
  siteId: SITE_A,
  name: "Q-07",
  model: { code: "GO2-W", name: "Unitree GO2-W" },
};
const RUN = "4d000000-0000-4000-8000-000000000001";
const CHECK = `GET /v1/sites/${SITE_A}/routes/${ROUTE}/versions/1/dispatch-check`;

function stack(check: () => { status?: number; body?: unknown }, run: () => unknown = () => null) {
  return stubApi({
    "GET /v1/sites": () => ({ body: SITES }),
    [`GET /v1/sites/${SITE_A}/maps`]: () => ({ body: MAPS }),
    [`GET /v1/sites/${SITE_A}/routes/${ROUTE}`]: () => ({
      body: { id: ROUTE, siteId: SITE_A, name: "Morning round", latestVersion: 1, versions: [] },
    }),
    [`GET /v1/sites/${SITE_A}/routes/${ROUTE}/versions/1`]: () => ({
      body: { ...version(1), validity: validity("valid") },
    }),
    "GET /v1/fleet": () => ({
      body: { serverTime: SERVER_TIME, sites: [], robots: [ROBOT], truncated: false },
    }),
    [CHECK]: check,
    [`POST /v1/sites/${SITE_A}/routes/${ROUTE}/versions/1/dispatches`]: () => ({
      status: 202,
      body: { runId: RUN },
    }),
    [`GET /v1/sites/${SITE_A}/runs/${RUN}`]: () => ({ body: run() }),
  });
}

const runView = (over: Record<string, unknown>) => ({
  id: RUN,
  robotId: ROBOT.id,
  missionStatus: "dispatched",
  missionReason: null,
  missionEndedAt: null,
  dataStatus: "awaiting_files",
  routeId: ROUTE,
  routeName: "Morning round",
  routeVersion: 1,
  mapVersion: 2,
  thermalRange: "150-900",
  delivery: { state: "offered", reason: null, deadline: "2026-12-23T10:02:00.000Z" },
  versionOnRobot: null,
  sent: { captures: [], thermalRange: "150-900" },
  dispatchedBy: { personId: "0e000000-0000-4000-8000-000000000001", name: "Oli Operator" },
  createdAt: "2026-12-23T10:00:00.000Z",
  ...over,
});

const path = `/routes/${SITE_A}/${ROUTE}/versions/1`;

afterEach(() => unmountApp());

for (const theme of ["dark", "light"] as const) {
  describe(`dispatching a route version (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("is hidden from people without robots.command", async () => {
      stack(() => ({ body: {} }));
      renderApp({ path, me: persona("viewer"), features: productionFeatures });
      await expect.element(page.getByRole("heading", { name: "Legs" })).toBeVisible();
      expect(page.getByRole("button", { name: "Dispatch" }).elements()).toHaveLength(0);
    });

    it("names the robot and the problem before anything is sent", async () => {
      const api = stack(() => ({
        body: {
          refusals: [{ code: "robot_software", detail: "The robot's software is too old." }],
          thermalRange: null,
          mapVersion: 2,
          versionOnRobot: null,
        },
      }));
      renderApp({ path, me: persona("operator"), features: productionFeatures });
      await page.getByRole("button", { name: "Dispatch" }).click();
      await page.getByRole("radio", { name: /Q-07/ }).click();
      await expect
        .element(
          page.getByText(
            "Q-07's robot software is too old for dispatch from the route planner. A technician needs to update the shim on Q-07.",
          ),
        )
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Dispatch to Q-07" })).toBeDisabled();
      await expectNoAxeViolations();
      expect(api.calls.some((c) => c.method === "POST")).toBe(false);
    });

    it("links a busy robot's refusal to the run it is on", async () => {
      stack(() => ({
        body: {
          refusals: [{ code: "run_active", detail: "The robot is on a run.", runId: RUN }],
          thermalRange: null,
          mapVersion: 2,
          versionOnRobot: null,
        },
      }));
      renderApp({ path, me: persona("operator"), features: productionFeatures });
      await page.getByRole("button", { name: "Dispatch" }).click();
      await page.getByRole("radio", { name: /Q-07/ }).click();
      await expect
        .element(page.getByText(/Q-07 is already on a run\. Dispatch when that run ends\./))
        .toBeVisible();
      await expect
        .element(page.getByRole("link", { name: "Open that run" }))
        .toHaveAttribute("href", `/routes/${SITE_A}/runs/${RUN}`);
    });

    it("dispatches by keyboard, and the run notice follows the run", async () => {
      let status = "dispatched";
      const api = stack(
        () => ({
          body: {
            refusals: [],
            thermalRange: { values: ["M20-100", "0-250", "150-900"], default: "150-900" },
            mapVersion: 2,
            versionOnRobot: 2,
          },
        }),
        () =>
          runView(
            status === "completed"
              ? {
                  missionStatus: "completed",
                  versionOnRobot: 2,
                  delivery: {
                    state: "written",
                    reason: null,
                    deadline: "2026-12-23T10:02:00.000Z",
                  },
                }
              : {},
          ),
      );
      const live = fakeLive();
      renderApp({ path, me: persona("operator"), features: productionFeatures, live });
      await page.getByRole("button", { name: "Dispatch" }).click();
      const radio = page.getByRole("radio", { name: /Q-07/ });
      await expect.element(radio).toBeVisible();
      // The dialog moves focus inside itself when it opens; pick the robot after that.
      await expect.poll(() => document.activeElement?.closest("[role=dialog]") !== null).toBe(true);
      (radio.element() as HTMLInputElement).focus();
      await expect.poll(() => document.activeElement === radio.element()).toBe(true);
      await userEvent.keyboard(" ");
      await expect.element(radio).toBeChecked();
      await expect.element(page.getByText(/Version on robot: v2/)).toBeVisible();
      await expect.element(page.getByText(/Aim directions are not yet confirmed/)).toBeVisible();
      const primary = page.getByRole("button", { name: "Dispatch to Q-07" });
      await expect.element(primary).toBeEnabled();
      await expectNoAxeViolations();
      (primary.element() as HTMLButtonElement).focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByText("Run on Q-07: Dispatched")).toBeVisible();
      const post = api.calls.find((c) => c.method === "POST");
      expect(post?.body).toMatchObject({ robotId: ROBOT.id, thermalRange: "150-900" });
      status = "completed";
      live.last().event({
        type: "site.run.changed",
        siteId: SITE_A,
        robotId: String(ROBOT.id),
        missionRunId: RUN,
      });
      await expect.element(page.getByText("Run on Q-07: Completed")).toBeVisible();
      await expect.element(page.getByRole("link", { name: "Open the run" })).toBeVisible();
    });
  });
}
