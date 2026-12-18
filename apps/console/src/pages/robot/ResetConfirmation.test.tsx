// Synthetic test data: not real tenants, sites or robots (CLAUDE.md §5.2).
/**
 * The reset confirmation in both themes (F-10, plan item 20; Technical Plan
 * §6, rule 7): opened by the command bar's Reset, bound to the error on
 * screen, cleared on a new error_id, offline and a reconnect; the reset names
 * that error and says the area was confirmed safe.
 */
import { personaById, SITE_A } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { stubApi } from "../../test/fake-api";
import { fakeLive } from "../../test/fake-live";
import { renderApp, unmountApp } from "../../test/render-app";
import { FLEET_RESPONSE, FLEET_ROBOTS, SERVER_TIME } from "../fleet/fixtures/synthetic/fleet";

const operator = () => {
  const p = personaById("operator");
  if (p === undefined) throw new Error("operator");
  return p.me;
};

const base = FLEET_ROBOTS.find((x) => x.name === "Q-07");
if (base === undefined) throw new Error("Q-07");
const FLEET_ONLY = new Set(["id", "name", "siteId", "role", "model", "latestStop"]);

/** Q-07 holding error e-7, at Site A; the test changes `robot` to move the robot on. */
function setup() {
  let robot: Record<string, unknown> = { ...base, siteId: SITE_A };
  const api = stubApi({
    "GET /v1/fleet": () => ({ body: { ...FLEET_RESPONSE, robots: [robot] } }),
    [`GET /v1/sites/${SITE_A}/robots/${String(base?.id)}/state`]: () => ({
      body: {
        ...Object.fromEntries(Object.entries(robot).filter(([k]) => !FLEET_ONLY.has(k))),
        serverTime: SERVER_TIME,
        online: true,
        missionResult: null,
        errorMessage: null,
        pose: null,
        latestCommands: { stopRequest: null, endMission: null, reset: null },
      },
    }),
    [`POST /v1/sites/${SITE_A}/robots/${String(base?.id)}/commands`]: () => ({
      status: 202,
      body: {},
    }),
  });
  const live = fakeLive();
  renderApp({
    path: `/fleet/${String(base?.id)}`,
    me: operator(),
    features: productionFeatures,
    live,
  });
  return {
    api,
    /** Changes the robot and delivers its live event, as robot-link would. */
    change: (over: Record<string, unknown>) => {
      robot = { ...robot, ...over };
      live.last().event({ type: "robot.state", siteId: SITE_A, robotId: String(base?.id) });
    },
  };
}

const box = () => page.getByRole("checkbox", { name: "I confirm the area around Q-07 is safe" });
const panelReset = () =>
  page.getByRole("region", { name: "Commands" }).getByRole("button", { name: "Reset Q-07" });
const confirmReset = () => page.getByRole("button", { name: "Reset Q-07" }).last();

async function openConfirmation() {
  await panelReset().click();
  await expect.element(box()).toBeVisible();
}

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the reset confirmation (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("needs the box ticked, then resets the error on screen with the area confirmed safe", async () => {
      const { api } = setup();
      await openConfirmation();
      await expect
        .element(confirmReset())
        .toHaveAccessibleDescription("Confirm the area is safe first");
      await box().click();
      await expect.element(confirmReset()).not.toHaveAttribute("aria-disabled", "true");
      await confirmReset().click();
      await expect.poll(() => api.calls.filter((c) => c.method === "POST").length).toBe(1);
      expect(api.calls.find((c) => c.method === "POST")?.body).toMatchObject({
        verb: "reset",
        revision: "e-7",
        ttlMs: 10_000,
        reset: { areaConfirmedSafe: true },
      });
    });

    it("is cleared when another error is latched", async () => {
      const { change } = setup();
      await openConfirmation();
      await box().click();
      await expect.element(box()).toBeChecked();
      change({ errorId: "e-8" });
      await expect.element(box()).not.toBeChecked();
    });

    it("is cleared when the robot goes offline, and stays clear when it is back", async () => {
      const { change } = setup();
      await openConfirmation();
      await box().click();
      change({ onlineUntil: "2026-12-18T09:00:00.000Z" });
      await expect.element(confirmReset()).toHaveAccessibleDescription("Robot offline");
      await expect.element(box()).not.toBeChecked();
      change({ onlineUntil: "2026-12-18T10:00:40.000Z" });
      await expect
        .element(confirmReset())
        .toHaveAccessibleDescription("Confirm the area is safe first");
      await expect.element(box()).not.toBeChecked();
    });

    it("is cleared when the robot reconnects", async () => {
      const { change } = setup();
      await openConfirmation();
      await box().click();
      await expect.element(box()).toBeChecked();
      change({ connectedAt: "2026-12-18T09:59:58.000Z" });
      await expect.element(box()).not.toBeChecked();
    });
  });
}
