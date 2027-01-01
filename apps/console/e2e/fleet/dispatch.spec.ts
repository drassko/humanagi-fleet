// Synthetic test data (CLAUDE.md §5.2): the site, the robots, the POI, the route and the map
// registry of the stack run; the point cloud and graph are the real reduced fixture C with its
// identity header (packages/shared/fixtures/maps/site-c-header).
/**
 * Route dispatch against the dev stack (F-18a plan P4, CUJ 1 and CUJ 2): fixture C is imported at
 * a site of its own, a POI is published on node 5 and the route 0 → 5 → 0 is published as r1 for
 * A2-W robots through the API. In the console, by keyboard (as the tenant admin: the stack has no
 * stored operator session; the operator's path is DispatchDialog.test.tsx), the Dispatch dialog first refuses the
 * robot while it is offline, then, with the simulated robot connected (it holds the dev signing
 * key, reports the Map in its registry and fetches from ingest), dispatches r1; the run notice
 * follows the run to completed. Axe in both themes on the dialog.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { ingestClient, loadSigningKey, type SimRobot } from "@humanagi/robot-sim";
import { REPO_ROOT, statePath } from "../auth/stack";
import { expect, expectAccessible, test } from "../support/me";
import {
  apiCall,
  INGEST_TARGET,
  publishEdit,
  registerRobots,
  robotFiles,
  simRobot,
  type Registered,
} from "./support";

test.use({ storageState: statePath("tenantAdmin") });

const FIXTURES = join(REPO_ROOT, "packages/shared/fixtures/maps");
const SIGNING_KEY = join(REPO_ROOT, "deploy/compose/certs/api-signing/signing-key.pub");
const SITE = `Dispatch e2e ${Date.now().toString(36)}`;
const POI_NODE = 5;

let robot: Registered;
let sim: SimRobot | undefined;

test.beforeAll(() => {
  // Two robots, so the first gets a sensor kit (--kits skips the last).
  const registered = registerRobots(2, "DSP", { site: SITE, kits: true });
  const first = registered[0];
  if (first === undefined) throw new Error("no robot registered");
  robot = first;
});

test.afterAll(async () => {
  await sim?.stop();
});

/** Focus and Enter: the keyboard's way to press a button. */
async function press(target: Locator) {
  await target.focus();
  await target.page().keyboard.press("Enter");
}

async function useTheme(page: Page, label: "Dark" | "Light") {
  await page.getByRole("button", { name: /account menu for/ }).click();
  await page.getByRole("menuitemradio", { name: label }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", label.toLowerCase());
}

/** A leg from the stored travel tables, once the worker has built them. */
async function leg(page: Page, siteId: string, version: number, from: number, to: number) {
  for (let i = 0; i < 240; i += 1) {
    const res = await apiCall<Record<string, unknown>>(
      page,
      "GET",
      `/v1/sites/${siteId}/map-versions/${version}/route-leg?from=${from}&to=${to}`,
    );
    if (res.status === 200) {
      const { nodes, anchors, hops, lengthM, timeS } = res.body;
      return { from, to, nodes, anchors, hops, lengthM, timeS };
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`the travel tables of version ${version} are not ready`);
}

/** Opens the Dispatch dialog and picks the robot, by keyboard. */
async function pickRobot(page: Page): Promise<Locator> {
  await press(page.getByRole("button", { name: "Dispatch", exact: true }));
  const dialog = page.getByRole("dialog", { name: "Dispatch r1" });
  await expect(dialog).toBeVisible();
  const radio = dialog.getByRole("radio", { name: new RegExp(robot.name) });
  await radio.focus();
  await page.keyboard.press("Space");
  await expect(radio).toBeChecked();
  return dialog;
}

test("a route is dispatched by keyboard; the run notice follows it to completed", async ({
  page,
}) => {
  test.setTimeout(480_000);

  // Fixture C with its identity header, at a site of its own.
  await page.goto("/maps");
  await page.getByRole("combobox", { name: "Site" }).click();
  await page.getByRole("option", { name: SITE, exact: true }).click();
  await page.getByRole("button", { name: "Import map" }).click();
  const importDialog = page.getByRole("dialog", { name: `Import a map at ${SITE}` });
  await importDialog.getByLabel("Point cloud").setInputFiles(join(FIXTURES, "site-c/cloud.pcd"));
  await importDialog
    .getByLabel("Pose graph")
    .setInputFiles(join(FIXTURES, "site-c-header/graph.json"));
  await importDialog.getByRole("button", { name: "Import map" }).click();
  await expect(importDialog.getByText("Map imported as version 1")).toBeVisible({
    timeout: 120_000,
  });
  await importDialog.getByRole("button", { name: "Done" }).click();
  const siteId = /\/maps\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? "";
  expect(siteId).not.toBe("");
  const poiId = crypto.randomUUID();
  const version = await publishEdit(page, siteId, (doc) => ({
    ...doc,
    pois: [
      ...doc.pois,
      {
        id: poiId,
        nodeId: POI_NODE,
        name: "Pump P-5",
        sensorPlatformType: null,
        aim: [],
        tasks: {},
      },
    ],
  }));
  const maps = await apiCall<{
    currentMapId: string;
    maps: { id: string; robotMapId: string | null }[];
  }>(page, "GET", `/v1/sites/${siteId}/maps`);
  const robotMapId = maps.body.maps.find((m) => m.id === maps.body.currentMapId)?.robotMapId;
  expect(robotMapId).toBeTruthy();

  // The route 0 → POI at 5 → 0, published as r1 for A2-W robots.
  const created = await apiCall<{ id: string }>(page, "POST", `/v1/sites/${siteId}/routes`, {
    name: "Pump round",
  });
  const routeId = created.body.id;
  const draft = await apiCall<{ revision: number; fencing: number }>(
    page,
    "POST",
    `/v1/sites/${siteId}/routes/${routeId}/draft`,
  );
  const items = [
    await leg(page, siteId, version, 0, POI_NODE),
    await leg(page, siteId, version, POI_NODE, 0),
  ];
  const saved = await apiCall(page, "PUT", `/v1/sites/${siteId}/routes/${routeId}/draft`, {
    revision: draft.body.revision,
    fencing: draft.body.fencing,
    document: {
      robotModel: "A2-W",
      startNode: 0,
      endNode: 0,
      stops: [{ poiId }],
      plan: null,
      legs: { versionNumber: version, items },
    },
  });
  expect(saved.status).toBe(200);
  const published = await apiCall(
    page,
    "POST",
    `/v1/sites/${siteId}/routes/${routeId}/draft/publish`,
    { fencing: draft.body.fencing },
  );
  expect(published.status).toBe(201);

  // CUJ 2: the robot is offline, so the dialog refuses it and sends nothing.
  await page.goto(`/routes/${siteId}/${routeId}/versions/1`);
  let dialog = await pickRobot(page);
  await expect(
    dialog.getByText(`${robot.name} is offline. Dispatch when it reconnects.`),
  ).toBeVisible();
  await expect(dialog.getByRole("button", { name: `Dispatch to ${robot.name}` })).toBeDisabled();
  await page.keyboard.press("Escape");

  // The simulated robot behind the shim: the dev key, the Map in its registry, ingest.
  sim = simRobot(robot, {
    waypointMs: 500,
    delivery: {
      keys: loadSigningKey(readFileSync(SIGNING_KEY, "utf8")),
      registry: [{ mapId: robotMapId ?? "", pcdFile: "site-c.pcd", pcdDir: "/home/unitree/map" }],
      ingest: () => ingestClient(INGEST_TARGET, robotFiles(robot)),
    },
  });
  await sim.start();

  // CUJ 1: dispatch by keyboard once the check passes.
  dialog = await pickRobot(page);
  const primary = dialog.getByRole("button", { name: `Dispatch to ${robot.name}` });
  await expect(async () => {
    // The check is read when the robot is picked; pick again until it has seen the robot online.
    if (await primary.isDisabled()) {
      await page.keyboard.press("Escape");
      await pickRobot(page);
    }
    await expect(primary).toBeEnabled({ timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  await expect(dialog.getByText(/Aim directions are not yet confirmed/)).toBeVisible();
  for (const theme of ["Dark", "Light"] as const) {
    await page.keyboard.press("Escape");
    await useTheme(page, theme);
    await pickRobot(page);
    await expect(primary).toBeEnabled();
    await expectAccessible(page);
  }
  await press(primary);
  await expect(
    page.getByText(new RegExp(`Run on ${robot.name}: (Dispatched|Running)`)),
  ).toBeVisible();
  await expect(page.getByText(`Run on ${robot.name}: Completed`)).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/Version on robot: v\d+/).first()).toBeVisible();
  await press(page.getByRole("link", { name: "Open the run" }));
  await expect(page.getByText("Completed", { exact: true })).toBeVisible();
  await expectAccessible(page);
});
