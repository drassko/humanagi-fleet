// Synthetic test data (CLAUDE.md §5.2): the site, the robot, the POIs and the route of the stack
// run; the point cloud and graph are the real reduced fixture C.
/**
 * The route planner against the dev stack (F-17a plan item 21; CUJ 1 and CUJ 2's B case): a
 * tenant admin imports fixture C at a site of its own, POIs are published on two nodes, a route
 * is created, auto-planned by the worker, reordered by keyboard, validated and published as r1,
 * which is valid on its own map version; a later map edit that moves an anchor makes it need a
 * re-plan. Axe in both themes on the planner. The operator journey (CUJ 4) is covered by
 * PlannerPage.test.tsx and the API role tests: the stack has no stored operator session.
 */
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { REPO_ROOT, statePath } from "../auth/stack";
import { expect, expectAccessible, test } from "../support/me";
import { publishEdit, registerRobots, seedPois } from "./support";

test.use({ storageState: statePath("tenantAdmin") });

const FIXTURES = join(REPO_ROOT, "packages/shared/fixtures/maps");
const SITE = `Routes e2e ${Date.now().toString(36)}`;
/** Fixture C nodes the POIs go on: reachable from home node 0 and back. */
const POI_NODES = [5, 9];

async function useTheme(page: Page, label: "Dark" | "Light") {
  await page.getByRole("button", { name: /account menu for/ }).click();
  await page.getByRole("menuitemradio", { name: label }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", label.toLowerCase());
}

async function choose(page: Page, field: string, option: RegExp | string) {
  await page.getByRole("combobox", { name: field }).click();
  await page.getByRole("option", { name: option }).first().click();
}

test("a tenant admin plans, reorders, validates and publishes a route; a map edit flags it", async ({
  page,
}) => {
  test.setTimeout(480_000);
  registerRobots(1, "RTE", { site: SITE });

  await page.goto("/maps");
  await page.getByRole("combobox", { name: "Site" }).click();
  await page.getByRole("option", { name: SITE, exact: true }).click();
  await page.getByRole("button", { name: "Import map" }).click();
  const dialog = page.getByRole("dialog", { name: `Import a map at ${SITE}` });
  await dialog.getByLabel("Point cloud").setInputFiles(join(FIXTURES, "site-c/cloud.pcd"));
  await dialog.getByLabel("Pose graph").setInputFiles(join(FIXTURES, "site-c/graph.json"));
  await dialog.getByRole("button", { name: "Import map" }).click();
  await expect(dialog.getByText("Map imported as version 1")).toBeVisible({ timeout: 120_000 });
  await dialog.getByRole("button", { name: "Done" }).click();
  const siteId = /\/maps\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? "";
  expect(siteId).not.toBe("");
  const seeded = await seedPois(page, siteId, POI_NODES);
  expect(seeded).toBe(2);

  // CUJ 1: create, plan, reorder, validate, publish.
  await page.goto(`/routes/${siteId}`);
  await page.getByLabel("New route name").fill("Pump round");
  await page.getByRole("button", { name: "New route" }).click();
  await expect(page.getByRole("heading", { name: "Pump round" })).toBeVisible();
  await choose(page, "Robot model", /^GO2-W/);
  await choose(page, "Start dock", "Node 0 · home");
  await choose(page, "End dock", "Node 0 · home");
  for (const n of POI_NODES) {
    await page.getByRole("checkbox", { name: `Stop at POI at node ${n}` }).click();
  }
  await page.getByRole("button", { name: "Auto-plan" }).click();
  await expect(
    page.getByRole("button", { name: /^Move POI at node \d+ down$/ }).first(),
  ).toBeVisible({
    timeout: 60_000,
  });
  // A reorder by keyboard: focus the first row's move-down and press Enter.
  const down = page.getByRole("button", { name: /^Move POI at node \d+ down$/ }).first();
  await down.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText(/Travel time/).first()).toBeVisible();

  for (const theme of ["Dark", "Light"] as const) {
    await useTheme(page, theme);
    await expectAccessible(page);
  }

  await page.getByRole("button", { name: "Validate" }).click();
  await expect(page.getByText("Closures are not checked (F-15c).")).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(/^Blocks:/)).toHaveCount(0);
  await page.getByRole("button", { name: "Publish r1" }).click();
  await expect(page.getByRole("heading", { name: "Pump round · r1" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("Valid", { exact: true })).toBeVisible();

  // CUJ 2, B: an edge from home straight to node 3 changes the robot's own search on leg 1.
  await publishEdit(page, siteId, (doc) => ({
    ...doc,
    edges: [
      ...(doc["edges"] as unknown[]),
      { a: 0, b: 3, speed: null, blind: false, direction: "both", costFactor: null },
    ],
  }));
  await page.goto(`/routes/${siteId}`);
  await expect(page.getByText("Needs re-plan")).toBeVisible({ timeout: 120_000 });
});
